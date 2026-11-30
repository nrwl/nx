//! Files on disk under a set of roots, sorted by workspace-relative path, with
//! the glob matches found in them. The ignored index hands these out, see
//! `IgnoredIndex::listing`. Explicit roots hidden beneath a skipped subtree
//! get their own visibility.
use super::super::OnceCache;
use super::{FilesExpansion, ProjectScope, parse_group};
use anyhow::Result;
use hashbrown::HashSet;
use parking_lot::Mutex;
use rayon::prelude::*;
use std::fs::Metadata;
use std::ops::Range;
use std::path::Path;
use std::sync::Arc;

use crate::native::utils::path::parent_dirs;
use crate::native::walker::{DiskWalkIgnores, PathPredicate, walk_disk};

pub(super) const MIN_PARALLEL_DISK_OPS: usize = 64;
pub(super) const MIN_DISK_CHUNK_SIZE: usize = 16;

struct ListedFile {
    path: String,
    // Length of the widest requested root whose walk can see this file.
    visible_from: usize,
}

impl ListedFile {
    fn new(path: String, visible_from: usize) -> Self {
        Self { path, visible_from }
    }
}

impl AsRef<str> for ListedFile {
    fn as_ref(&self) -> &str {
        &self.path
    }
}

// A sibling such as "pkg-tests" sorts between "pkg" and "pkg/".
fn below<T: AsRef<str>>(files: &[T], root: &str) -> Range<usize> {
    if root.is_empty() {
        return 0..files.len();
    }
    let prefix = format!("{root}/");
    let start = files.partition_point(|f| f.as_ref() < prefix.as_str());
    let end = start + files[start..].partition_point(|f| f.as_ref().starts_with(&prefix));
    start..end
}

fn exact<T: AsRef<str>>(files: &[T], path: &str) -> Option<usize> {
    files.binary_search_by(|f| f.as_ref().cmp(path)).ok()
}

/// The ids `glob`'s negations exclude, sorted.
fn negative_ids<T: AsRef<str>>(files: &[T], glob: &str) -> Result<Vec<u32>> {
    let mut ids = Vec::new();
    for n in parse_group(&[glob])?.1 {
        let root = n.root.as_str();
        ids.extend(
            exact(files, root)
                .into_iter()
                .chain(below(files, root))
                .filter(|&i| n.excludes(files[i].as_ref()))
                .map(|i| i as u32),
        );
    }
    ids.sort_unstable();
    ids.dedup();
    Ok(ids)
}

/// Drops every negative id from `positives`, which are sorted and unique.
pub(super) fn subtract(positives: &mut Vec<u32>, negatives: &[Arc<Vec<u32>>]) {
    let probes = negatives.iter().map(|g| g.len()).sum::<usize>();
    // Tiny positives can probe broad negative sets directly. Otherwise
    // subtract sorted IDs in one pass, preserving canonical path order.
    if probes > positives.len().saturating_mul(32) {
        positives.retain(|id| negatives.iter().all(|g| g.binary_search(id).is_err()));
    } else if probes != 0 {
        let mut excluded: Vec<_> = negatives.iter().flat_map(|g| g.iter().copied()).collect();
        excluded.sort_unstable();
        excluded.dedup();
        let mut excluded = excluded.into_iter().peekable();
        positives.retain(|id| {
            while excluded.next_if(|n| n < id).is_some() {}
            excluded.next_if_eq(id).is_none()
        });
    }
}

enum Found {
    File(ListedFile),
    Directory(String),
}

struct PositiveMatches {
    // Exact files bypass project scope. Directory matches retain the walk
    // root so each group can apply its own nested project boundaries.
    directory: Option<String>,
    ids: Vec<u32>,
}

pub(crate) struct DiskListing {
    files: Vec<ListedFile>,
    directory_roots: HashSet<String>,
    pub(super) counts: ListingCounts,
    positives: OnceCache<Vec<PositiveMatches>>,
    negatives: OnceCache<Vec<u32>>,
}

#[derive(Default)]
pub(super) struct ListingCounts {
    pub(super) requested_roots: usize,
    pub(super) traversal_starts: usize,
    pub(super) read_dir_calls: usize,
    pub(super) files: usize,
    pub(super) scan_seconds: f64,
}

impl DiskListing {
    /// One walk of `roots`. Each of `tracked` the walk does not find is kept
    /// too: an exact read the file map vouches for may be absent on disk.
    pub(crate) fn walk(
        workspace_root: &Path,
        roots: HashSet<&str>,
        tracked: HashSet<&str>,
    ) -> Result<Self> {
        let mut listing =
            Self::walk_with_metadata(workspace_root, roots, |path| std::fs::metadata(path).ok())?;
        let mut extra: Vec<_> = tracked
            .into_iter()
            .filter(|path| listing.exact(path).is_none())
            .map(|path| ListedFile::new(path.to_owned(), usize::MAX))
            .collect();
        if !extra.is_empty() {
            listing.files.append(&mut extra);
            listing
                .files
                .par_sort_unstable_by(|a, b| a.path.cmp(&b.path));
        }
        Ok(listing)
    }

    fn walk_with_metadata(
        workspace_root: &Path,
        roots: HashSet<&str>,
        metadata: impl Fn(&Path) -> Option<Metadata> + Sync,
    ) -> Result<Self> {
        let timer = std::time::Instant::now();
        let mut counts = ListingCounts {
            requested_roots: roots.len(),
            ..Default::default()
        };
        let ignores = DiskWalkIgnores::new()?;
        let skipped = |dir: &str| ignores.skips(&workspace_root.join(dir));
        let mut directory_roots = HashSet::new();
        let mut files = Vec::new();
        let mut pending = roots;
        while !pending.is_empty() {
            // A root an ancestor's walk should reach waits to see whether it does.
            let (awaiting, starts): (HashSet<_>, Vec<_>) =
                pending.par_iter().copied().partition(|root| {
                    let ancestor = parent_dirs(root)
                        .chain([""])
                        .find(|dir| pending.contains(dir));
                    !root.is_empty()
                        && ancestor.is_some_and(|ancestor| {
                            !std::iter::once(*root)
                                .chain(parent_dirs(root))
                                .take_while(|dir| dir.len() > ancestor.len())
                                .any(skipped)
                        })
                });
            let stat =
                |root| metadata(&workspace_root.join(root)).map(|meta| (root, meta.file_type()));
            let stats: Vec<_> =
                if starts.len() >= MIN_PARALLEL_DISK_OPS && rayon::current_num_threads() > 1 {
                    starts
                        .into_par_iter()
                        .with_min_len(MIN_DISK_CHUNK_SIZE)
                        .filter_map(stat)
                        .collect()
                } else {
                    starts.into_iter().filter_map(stat).collect()
                };
            let mut walks = Vec::new();
            for (root, kind) in stats {
                if kind.is_file() {
                    files.push(ListedFile::new(root.to_owned(), root.len()));
                    continue;
                }
                directory_roots.insert(root.to_owned());
                if kind.is_dir() {
                    walks.push(workspace_root.join(root));
                }
            }
            counts.traversal_starts += walks.len();
            let reached = Mutex::new(Vec::new());
            let found = walk_disk(
                &walks,
                workspace_root,
                &[],
                rayon::current_num_threads(),
                |entry| {
                    if let Some(&root) = awaiting.get(&*entry.path) {
                        reached.lock().push(root);
                    }
                    let path = entry.path.into_owned();
                    if entry.is_dir {
                        return Some(Found::Directory(path));
                    }
                    // The walk's start is `depth` segments up.
                    let visible_from = (0..entry.depth)
                        .fold(path.len(), |end, _| path[..end].rfind('/').unwrap_or(0));
                    Some(Found::File(ListedFile::new(path, visible_from)))
                },
            )?;
            for found in found {
                match found {
                    Found::File(file) => files.push(file),
                    Found::Directory(dir) => {
                        counts.read_dir_calls += 1;
                        directory_roots.insert(dir);
                    }
                }
            }
            pending = awaiting;
            for root in reached.into_inner() {
                pending.remove(root);
            }
        }
        files.par_sort_unstable_by(|a, b| a.path.cmp(&b.path));
        counts.files = files.len();
        counts.scan_seconds = timer.elapsed().as_secs_f64();
        Ok(Self {
            files,
            directory_roots,
            counts,
            positives: OnceCache::new(),
            negatives: OnceCache::new(),
        })
    }

    pub(super) fn len(&self) -> usize {
        self.files.len()
    }

    pub(super) fn path(&self, id: u32) -> &str {
        &self.files[id as usize].path
    }

    /// What a walk from `dir` saw, when this listing walked it.
    pub(super) fn walked_from<'a>(&'a self, dir: &'a str) -> Option<impl Iterator<Item = &'a str>> {
        self.directory_roots.contains(dir).then(|| {
            self.files[self.below(dir)]
                .iter()
                .filter(move |file| file.visible_from <= dir.len())
                .map(|file| file.path.as_str())
        })
    }

    fn below(&self, root: &str) -> Range<usize> {
        below(&self.files, root)
    }

    fn exact(&self, path: &str) -> Option<usize> {
        exact(&self.files, path)
    }

    // Exact tracked files still use the workspace snapshot up front. Directory
    // matches must be visible from the requested root, including at ignored boundaries.
    fn positive_matches(&self, glob: &str, tracked: PathPredicate) -> Result<Vec<PositiveMatches>> {
        let mut matches = Vec::new();
        for positive in parse_group(&[glob])?.0 {
            let root = &positive.root;
            let has_pattern = positive.below.is_pattern();
            if let Some(id) = self.exact(root) {
                let file = &self.files[id];
                if !has_pattern && (tracked(root) || file.visible_from != usize::MAX) {
                    matches.push(PositiveMatches {
                        directory: None,
                        ids: vec![id as u32],
                    });
                    continue;
                }
                if file.visible_from != usize::MAX {
                    continue;
                }
            }
            if !self.directory_roots.contains(root) {
                continue;
            }
            let ids: Vec<_> = self
                .below(root)
                .filter(|&i| {
                    let file = &self.files[i];
                    file.visible_from <= root.len() && positive.matches(&file.path)
                })
                .map(|i| i as u32)
                .collect();
            if !ids.is_empty() {
                matches.push(PositiveMatches {
                    directory: Some(positive.root),
                    ids,
                });
            }
        }
        Ok(matches)
    }

    /// The ids of the files a group matches, in path order. Each glob's
    /// matches are found once and kept with the listing.
    pub(super) fn match_ids(
        &self,
        globs: &[impl AsRef<str>],
        roots: &[String],
        tracked: PathPredicate,
    ) -> Result<Vec<u32>> {
        let scope = std::cell::OnceCell::new();
        let mut positives = Vec::new();
        let mut negatives = Vec::new();
        for glob in globs.iter().map(AsRef::as_ref) {
            if glob.starts_with('!') {
                let group = self
                    .negatives
                    .get_or_try_init(glob.to_string(), || negative_ids(&self.files, glob))?;
                if !group.is_empty() {
                    negatives.push(group);
                }
                continue;
            }
            let group = self
                .positives
                .get_or_try_init(glob.to_string(), || self.positive_matches(glob, tracked))?;
            for matched in group.iter() {
                let nested = matched.directory.as_deref().and_then(|dir| {
                    let scope = scope.get_or_init(|| ProjectScope::new(roots));
                    scope.nested_roots(dir).next().map(|_| (dir, scope))
                });
                if let Some((dir, scope)) = nested {
                    positives.extend(matched.ids.iter().copied().filter(|&id| {
                        !scope.crosses_nested_root(dir, &self.files[id as usize].path)
                    }));
                } else {
                    positives.extend_from_slice(&matched.ids);
                }
            }
        }
        positives.sort_unstable();
        positives.dedup();
        subtract(&mut positives, &negatives);
        Ok(positives)
    }

    pub(crate) fn paths(
        &self,
        globs: &[impl AsRef<str>],
        roots: &[String],
        tracked: PathPredicate,
    ) -> Result<FilesExpansion> {
        Ok(FilesExpansion {
            files: self
                .match_ids(globs, roots, tracked)?
                .into_iter()
                .map(|id| self.path(id).to_owned())
                .collect(),
        })
    }
}

/// The files the ignored index holds under its listed directories, as one
/// sorted list kept across hash calls until a file joins or leaves it, with
/// each glob's matches below the directories it names. See
/// `IgnoredIndex::member_listing`.
pub(crate) struct MemberListing {
    files: Vec<String>,
    positives: OnceCache<Vec<EntryMatches>>,
    negatives: OnceCache<Vec<u32>>,
}

/// One positive entry of a glob: the directory it reads from, and the listed
/// files below that it names.
pub(super) struct EntryMatches {
    pub(super) root: String,
    pub(super) pattern: bool,
    pub(super) ids: Vec<u32>,
}

impl MemberListing {
    /// `files` sorted, as the index keeps them.
    pub(crate) fn new(files: Vec<String>) -> Self {
        Self {
            files,
            positives: OnceCache::new(),
            negatives: OnceCache::new(),
        }
    }

    pub(super) fn path(&self, id: u32) -> &str {
        &self.files[id as usize]
    }

    pub(super) fn positives(&self, glob: &str) -> Result<Arc<Vec<EntryMatches>>> {
        self.positives.get_or_try_init(glob.to_string(), || {
            Ok(parse_group(&[glob])?
                .0
                .into_iter()
                .map(|entry| EntryMatches {
                    pattern: entry.below.is_pattern(),
                    ids: below(&self.files, &entry.root)
                        .filter(|&i| entry.matches(&self.files[i]))
                        .map(|i| i as u32)
                        .collect(),
                    root: entry.root,
                })
                .collect())
        })
    }

    pub(super) fn negatives(&self, glob: &str) -> Result<Arc<Vec<u32>>> {
        self.negatives
            .get_or_try_init(glob.to_string(), || negative_ids(&self.files, glob))
    }

    #[cfg(test)]
    pub(super) fn cached_globs(&self) -> usize {
        self.positives.len() + self.negatives.len()
    }
}

#[cfg(test)]
mod tests {
    use super::super::{Source, expand_globs};
    use super::*;
    use crate::native::walker::disk_relative_path;
    use assert_fs::TempDir;

    #[cfg(unix)]
    #[test]
    fn a_raw_backslash_cannot_alias_a_directory_root() -> Result<()> {
        let temp = TempDir::new()?;
        let workspace = temp.path();
        std::fs::create_dir_all(workspace.join("pkg/a/b"))?;
        std::fs::write(workspace.join(r"pkg/a\b"), "raw filename")?;
        std::fs::write(workspace.join("pkg/a/b/x.js"), "selected file")?;
        let listing = DiskListing::walk(
            workspace,
            ["pkg", "pkg/a/b"].into_iter().collect(),
            HashSet::new(),
        )?;
        let source = Source::fileset_from_disk(workspace);
        for glob in ["pkg/a/b/*.js", "pkg/a/b", "pkg/**/*"] {
            let expected = vec!["pkg/a/b/x.js"];
            assert_eq!(listing.paths(&[glob], &[], &|_| false)?.files, expected);
            assert_eq!(expand_globs(&[glob], &[], &source)?.files, expected);
        }
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn a_non_utf8_path_has_no_lossy_listing_key() {
        use std::ffi::OsStr;
        use std::os::unix::ffi::OsStrExt;

        let root = Path::new("workspace");
        let invalid = root.join(OsStr::from_bytes(b"pkg/name-\xff"));
        assert!(disk_relative_path(root, &invalid).is_none());
        let valid = root.join("pkg/name-\u{fffd}");
        assert_eq!(
            disk_relative_path(root, &valid).as_deref(),
            Some("pkg/name-\u{fffd}")
        );
    }

    #[test]
    fn literal_roots_stat_in_parallel_after_ancestor_walks() -> Result<()> {
        use std::sync::atomic::{AtomicUsize, Ordering::Relaxed};
        use std::time::Duration;

        let temp = TempDir::new()?;
        let workspace = temp.path();
        let paths: Vec<_> = (0..128).map(|i| format!("pkg/file-{i:03}")).collect();
        std::fs::create_dir(workspace.join("pkg"))?;
        for path in &paths {
            std::fs::write(workspace.join(path), "sample")?;
        }
        let pool = rayon::ThreadPoolBuilder::new().num_threads(4).build()?;
        for ancestor in [false, true] {
            let mut roots: HashSet<_> = paths.iter().map(String::as_str).collect();
            if ancestor {
                roots.insert("pkg");
            }
            let calls = AtomicUsize::new(0);
            let workers = AtomicUsize::new(0);
            let listing = pool.install(|| {
                DiskListing::walk_with_metadata(workspace, roots, |path| {
                    calls.fetch_add(1, Relaxed);
                    workers.fetch_or(1 << rayon::current_thread_index().unwrap(), Relaxed);
                    std::thread::sleep(Duration::from_millis(1));
                    std::fs::metadata(path).ok()
                })
            })?;
            assert_eq!(listing.files.len(), paths.len());
            assert_eq!(calls.load(Relaxed), if ancestor { 1 } else { paths.len() });
            assert_eq!(workers.load(Relaxed).count_ones() > 1, !ancestor);
        }
        Ok(())
    }

    #[test]
    fn positive_cache_scales_with_globs_across_large_scopes() -> Result<()> {
        let temp = TempDir::new()?;
        let workspace = temp.path();
        let projects: Vec<_> = (0..256).map(|i| format!("packages/pkg-{i}")).collect();
        let globs: Vec<_> = projects
            .iter()
            .map(|root| format!("{root}/**/*.js"))
            .collect();
        let mut expected: Vec<_> = projects
            .iter()
            .map(|root| format!("{root}/index.js"))
            .collect();
        expected.sort_unstable();
        for path in &expected {
            let file = workspace.join(path);
            std::fs::create_dir_all(file.parent().unwrap())?;
            std::fs::write(file, "sample")?;
        }
        let listing = DiskListing::walk(
            workspace,
            ["packages"].into_iter().collect(),
            HashSet::new(),
        )?;
        let mut scope = projects;
        for extra_root in ["other/project-a", "other/project-b"] {
            scope.push(extra_root.to_owned());
            assert_eq!(listing.paths(&globs, &scope, &|_| false)?.files, expected);
            assert_eq!(listing.positives.len(), globs.len());
            scope.pop();
        }
        Ok(())
    }

    #[test]
    fn cached_brace_matches_apply_each_groups_nested_project_boundaries() -> Result<()> {
        let temp = TempDir::new()?;
        let workspace = temp.path();
        std::fs::create_dir_all(workspace.join("pkg/a/nested"))?;
        std::fs::create_dir_all(workspace.join("pkg/b"))?;
        for file in ["pkg/a/index.js", "pkg/a/nested/index.js", "pkg/b/index.js"] {
            std::fs::write(workspace.join(file), "sample")?;
        }
        let listing = DiskListing::walk(workspace, ["pkg"].into_iter().collect(), HashSet::new())?;
        let globs = ["pkg/{a,b}/**/*.js"];
        let source = Source::fileset_from_disk(workspace);
        let scopes = [vec![], vec!["pkg/a".into(), "pkg/a/nested".into()]];
        for scope in scopes {
            let expected = expand_globs(&globs, &scope, &source)?.files;
            assert_eq!(listing.paths(&globs, &scope, &|_| false)?.files, expected);
            assert_eq!(
                expected.contains(&"pkg/a/nested/index.js".to_owned()),
                scope.is_empty()
            );
        }
        assert_eq!(listing.positives.len(), 1);
        Ok(())
    }

    #[test]
    fn invalid_positive_patterns_are_reported_even_for_missing_directories() -> Result<()> {
        let temp = TempDir::new()?;
        let root = temp.path();
        let group = ["new/[z-a]"];
        let source = Source::fileset_from_disk(root);
        for exists in [false, true] {
            if exists {
                std::fs::create_dir(root.join("new"))?;
            }
            let listing = DiskListing::walk(root, ["new"].into_iter().collect(), HashSet::new())?;
            let old = expand_globs(&group, &[], &source);
            let indexed = listing.paths(&group, &[], &|_| false);
            assert!(old.is_err());
            assert_eq!(
                indexed.err().map(|e| e.to_string()),
                old.err().map(|e| e.to_string())
            );
        }
        Ok(())
    }

    #[test]
    fn malformed_globs_are_reported_in_group_order() -> Result<()> {
        let temp = TempDir::new()?;
        let workspace = temp.path();
        std::fs::create_dir(workspace.join("pkg"))?;
        let source = Source::fileset_from_disk(workspace);
        let listing = DiskListing::walk(workspace, ["pkg"].into_iter().collect(), HashSet::new())?;
        for globs in [["pkg/[z-a]", "!other/[9-1]"], ["!other/[9-1]", "pkg/[z-a]"]] {
            assert_eq!(
                listing
                    .paths(&globs, &[], &|_| false)
                    .err()
                    .unwrap()
                    .to_string(),
                expand_globs(&globs, &[], &source)
                    .err()
                    .unwrap()
                    .to_string()
            );
        }
        Ok(())
    }

    #[test]
    fn overlapping_walks_agree_with_independent_expansion_across_visibility_boundaries()
    -> Result<()> {
        let temp = TempDir::new()?;
        let external = TempDir::new()?;
        let workspace = temp.path();
        for name in [
            "pkg/src/a.ts",
            "pkg/src/b.css",
            "pkg-extra/z.ts",
            "pkg/nested/a.ts",
            "pkg/node_modules/sub/hidden.ts",
            "pkg/node_modules/sub/deep/hidden.ts",
        ] {
            let path = workspace.join(name);
            std::fs::create_dir_all(path.parent().unwrap())?;
            std::fs::write(path, "x")?;
        }
        #[cfg(unix)]
        {
            std::fs::create_dir(external.path().join("deeper"))?;
            for name in ["linked.ts", "deeper/linked.ts"] {
                std::fs::write(external.path().join(name), "x")?;
            }
            std::os::unix::fs::symlink(external.path(), workspace.join("pkg/external"))?;
            std::os::unix::fs::symlink(
                workspace.join("pkg/src/a.ts"),
                workspace.join("pkg/linked.ts"),
            )?;
        }
        let roots = [
            "",
            "pkg",
            "pkg/src",
            "pkg-extra",
            "pkg/node_modules/sub",
            "pkg/node_modules/sub/deep",
            "pkg/external",
            "pkg/external/deeper",
            "missing",
        ];
        let scope_roots = vec!["pkg".into(), "pkg/nested".into()];
        let listing = DiskListing::walk(workspace, roots.into_iter().collect(), HashSet::new())?;
        let patterns = [
            "pkg/**/*.ts",
            "pkg/src",
            "pkg/src/**/*.{ts,css}",
            "pkg-extra/**/*.ts",
            "pkg/node_modules/sub/**/*.ts",
            "missing/*.ts",
            "pkg/src/a.ts",
            "pkg/external/**/*.ts",
            "pkg/linked.ts",
            "**/*.ts",
        ];
        for glob in patterns {
            let glob = glob.to_string();
            assert_eq!(
                listing.paths(&[&glob], &scope_roots, &|_| false)?.files,
                expand_globs(
                    std::slice::from_ref(&glob),
                    &scope_roots,
                    &Source::fileset_from_disk(workspace)
                )?
                .files,
                "{glob}"
            );
        }
        assert_eq!(listing.counts.read_dir_calls, listing.directory_roots.len());
        let new_file = "pkg/src/producer-output.ts";
        std::fs::write(workspace.join(new_file), "new contents")?;
        let fresh = DiskListing::walk(workspace, ["pkg"].into_iter().collect(), HashSet::new())?;
        assert!(
            fresh
                .paths(&["pkg/src/*.ts"], &scope_roots, &|_| false)?
                .files
                .iter()
                .any(|p| p == new_file)
        );
        Ok(())
    }
}
