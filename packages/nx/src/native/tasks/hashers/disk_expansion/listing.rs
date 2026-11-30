//! Files on disk sorted by workspace-relative path, with the glob matches
//! found in them: walked for one call, or kept by the ignored index while its
//! watch keeps them current. See `IgnoredIndex::listing` and
//! `IgnoredIndex::member_listing`. Explicit roots hidden beneath a skipped
//! subtree get their own visibility.
use super::super::OnceCache;
use super::{Negation, ProjectScope, parse_group};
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

/// What a group's entry finds at its root this call.
#[derive(Clone, Copy, PartialEq, Debug)]
pub(super) enum RootState {
    Missing,
    File,
    Listed,
    /// No listing answers for it, so the group expands the ordinary way.
    Unlisted,
}

/// One positive entry of a glob: the directory it reads from, and the listed
/// files below it that the entry names and a walk from there can see.
struct EntryMatches {
    root: String,
    pattern: bool,
    ids: Vec<u32>,
}

/// What one call makes of an entry: nothing, the exact path (by id when
/// listed), or the files below its root.
#[derive(Clone, Copy)]
enum Pick {
    Skip,
    Literal(Option<u32>),
    Directory,
}

struct CallGlob {
    entries: Arc<Vec<EntryMatches>>,
    picks: Vec<Pick>,
}

/// One call's view of a listing: each glob's entries decided against this
/// call's roots, and the parsed exclusions an unlisted path is checked
/// against.
#[derive(Default)]
pub(super) struct CallMatches {
    globs: OnceCache<Option<CallGlob>>,
    negations: OnceCache<Vec<Negation>>,
}

/// A group's files: listed ones by id, in path order, and exact paths the
/// listing does not hold.
#[derive(Default)]
pub(super) struct Resolved {
    pub(super) ids: Vec<u32>,
    pub(super) unlisted: Vec<String>,
}

/// Files on disk sorted by path, with each glob's matches kept beside them.
/// A walked listing serves one call and knows which directories it read;
/// a kept one is the ignored index's files, served while its watch keeps
/// them current, and each call says which directories it may answer for.
pub(crate) struct DiskListing {
    files: Vec<ListedFile>,
    /// The directories the walk read: `None` for a kept listing.
    walked: Option<HashSet<String>>,
    pub(super) counts: ListingCounts,
    positives: OnceCache<Vec<EntryMatches>>,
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

    /// The ignored index's files, `files` sorted as it keeps them.
    pub(crate) fn kept(files: Vec<String>) -> Self {
        Self {
            files: files
                .into_iter()
                .map(|path| ListedFile::new(path, 0))
                .collect(),
            walked: None,
            counts: ListingCounts::default(),
            positives: OnceCache::new(),
            negatives: OnceCache::new(),
        }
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
            walked: Some(directory_roots),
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
        self.walked.as_ref()?.contains(dir).then(|| {
            self.files[self.below(dir)]
                .iter()
                .filter(move |file| file.visible_from <= dir.len())
                .map(|file| file.path.as_str())
        })
    }

    /// What a walked listing found at `root`. A kept listing cannot say.
    pub(super) fn walked_state(&self, root: &str) -> Option<RootState> {
        let walked = self.walked.as_ref()?;
        let found_file = self
            .exact(root)
            .is_some_and(|id| self.files[id].visible_from != usize::MAX);
        Some(if found_file {
            RootState::File
        } else if walked.contains(root) {
            RootState::Listed
        } else {
            RootState::Missing
        })
    }

    fn below(&self, root: &str) -> Range<usize> {
        below(&self.files, root)
    }

    fn exact(&self, path: &str) -> Option<usize> {
        exact(&self.files, path)
    }

    fn positives(&self, glob: &str) -> Result<Arc<Vec<EntryMatches>>> {
        self.positives.get_or_try_init(glob.to_string(), || {
            Ok(parse_group(&[glob])?
                .0
                .into_iter()
                .map(|entry| EntryMatches {
                    pattern: entry.below.is_pattern(),
                    ids: self
                        .below(&entry.root)
                        .filter(|&i| {
                            let file = &self.files[i];
                            file.visible_from <= entry.root.len() && entry.matches(&file.path)
                        })
                        .map(|i| i as u32)
                        .collect(),
                    root: entry.root,
                })
                .collect())
        })
    }

    /// Decides each entry of `glob` once per call: `tracked` and `state`
    /// answer for the call. `None` when an entry's root has no listing.
    fn decide(
        &self,
        glob: &str,
        tracked: PathPredicate,
        state: &dyn Fn(&str) -> Option<RootState>,
    ) -> Result<Option<CallGlob>> {
        let entries = self.positives(glob)?;
        let mut picks = Vec::with_capacity(entries.len());
        for entry in entries.iter() {
            let pick = if !entry.pattern && tracked(&entry.root) {
                Pick::Literal(self.exact(&entry.root).map(|id| id as u32))
            } else {
                match state(&entry.root) {
                    Some(RootState::File) if !entry.pattern => {
                        Pick::Literal(self.exact(&entry.root).map(|id| id as u32))
                    }
                    Some(RootState::File | RootState::Missing) => Pick::Skip,
                    Some(RootState::Listed) => Pick::Directory,
                    Some(RootState::Unlisted) | None => return Ok(None),
                }
            };
            picks.push(pick);
        }
        Ok(Some(CallGlob { entries, picks }))
    }

    /// The files a group matches. `tracked` and `state` say what each
    /// entry's root is this call, and `call` keeps those answers. `None`
    /// when a root has no listing to answer for it.
    pub(super) fn resolve(
        &self,
        globs: &[impl AsRef<str>],
        project_roots: &[String],
        tracked: PathPredicate,
        state: &dyn Fn(&str) -> Option<RootState>,
        call: &CallMatches,
    ) -> Result<Option<Resolved>> {
        let mut positives = Vec::new();
        let mut negatives = Vec::new();
        let mut negation_globs = Vec::new();
        for glob in globs.iter().map(AsRef::as_ref) {
            if glob.starts_with('!') {
                let excluded = self
                    .negatives
                    .get_or_try_init(glob.to_string(), || negative_ids(&self.files, glob))?;
                if !excluded.is_empty() {
                    negatives.push(excluded);
                }
                negation_globs.push(glob);
            } else {
                let decided = call
                    .globs
                    .get_or_try_init(glob.to_string(), || self.decide(glob, tracked, state))?;
                if decided.is_none() {
                    return Ok(None);
                }
                positives.push(decided);
            }
        }
        let scope = std::cell::OnceCell::new();
        let mut resolved = Resolved::default();
        for decided in positives
            .iter()
            .filter_map(|decided| Option::as_ref(decided))
        {
            for (entry, pick) in decided.entries.iter().zip(&decided.picks) {
                match *pick {
                    Pick::Skip => {}
                    Pick::Literal(Some(id)) => resolved.ids.push(id),
                    Pick::Literal(None) => resolved.unlisted.push(entry.root.clone()),
                    Pick::Directory => {
                        let scope = scope.get_or_init(|| ProjectScope::new(project_roots));
                        if scope.nested_roots(&entry.root).next().is_some() {
                            resolved.ids.extend(entry.ids.iter().copied().filter(|&id| {
                                !scope.crosses_nested_root(&entry.root, self.path(id))
                            }));
                        } else {
                            resolved.ids.extend_from_slice(&entry.ids);
                        }
                    }
                }
            }
        }
        resolved.ids.sort_unstable();
        resolved.ids.dedup();
        subtract(&mut resolved.ids, &negatives);
        if !resolved.unlisted.is_empty() {
            let negations = negation_globs
                .into_iter()
                .map(|glob| {
                    call.negations
                        .get_or_try_init(glob.to_owned(), || Ok(parse_group(&[glob])?.1))
                })
                .collect::<Result<Vec<_>>>()?;
            resolved.unlisted.retain(|path| {
                !negations
                    .iter()
                    .flat_map(|n| n.iter())
                    .any(|n| n.excludes(path))
            });
            resolved.unlisted.sort_unstable();
            resolved.unlisted.dedup();
        }
        Ok(Some(resolved))
    }

    /// Every resolved path in order, with its id when listed.
    pub(super) fn ordered<'a>(&'a self, resolved: &'a Resolved) -> Vec<(&'a str, Option<u32>)> {
        let mut ordered: Vec<_> = resolved
            .ids
            .iter()
            .map(|&id| (self.path(id), Some(id)))
            .collect();
        if !resolved.unlisted.is_empty() {
            ordered.extend(resolved.unlisted.iter().map(|path| (path.as_str(), None)));
            ordered.sort_unstable_by(|a, b| a.0.cmp(b.0));
            ordered.dedup_by(|a, b| a.0 == b.0);
        }
        ordered
    }

    /// A walked listing's files for a group, see `resolve`.
    #[cfg(test)]
    pub(crate) fn paths(
        &self,
        globs: &[impl AsRef<str>],
        roots: &[String],
        tracked: PathPredicate,
    ) -> Result<super::FilesExpansion> {
        use anyhow::Context;
        let resolved = self
            .resolve(
                globs,
                roots,
                tracked,
                &|root| self.walked_state(root),
                &CallMatches::default(),
            )?
            .context("a walked listing answers for every root")?;
        Ok(super::FilesExpansion {
            files: self
                .ordered(&resolved)
                .into_iter()
                .map(|(path, _)| path.to_owned())
                .collect(),
        })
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
    fn a_vouched_path_missing_on_disk_counts_only_while_vouched_for() -> Result<()> {
        let temp = TempDir::new()?;
        let tracked = ["absent.ts"].into_iter().collect();
        let listing = DiskListing::walk(temp.path(), HashSet::new(), tracked)?;
        assert_eq!(
            listing.paths(&["absent.ts"], &[], &|_| true)?.files,
            ["absent.ts"]
        );
        assert!(
            listing
                .paths(&["absent.ts"], &[], &|_| false)?
                .files
                .is_empty()
        );
        Ok(())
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
        assert_eq!(
            listing.counts.read_dir_calls,
            listing.walked.as_ref().unwrap().len()
        );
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
