//! Files on disk sorted by workspace-relative path, with the glob matches
//! found in them: walked for one call, or kept by the ignored index while its
//! watch keeps them current. See `IgnoredIndex::listing` and
//! `IgnoredIndex::member_listing`. Explicit roots hidden beneath a skipped
//! subtree get their own visibility.
use super::glob_matches::{
    CallMatches, EntryMatches, Excluded, GlobEntries, GlobMatches, GlobRules, Resolved, RootState,
    SortedPaths, below, exact,
};
use super::{Negation, parse_group};
use anyhow::Result;
use hashbrown::HashSet;
use parking_lot::Mutex;
use rayon::prelude::*;
use std::fs::Metadata;
use std::path::Path;

use crate::native::utils::path::parent_dirs;
use crate::native::walker::{DiskWalkIgnores, PathPredicate, disk_relative_path, walk_disk};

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

enum Found {
    File(ListedFile),
    Directory(String),
}

/// The `includeIgnored` glob rules: the disk glob engine, where a walk from
/// an entry's root must be able to see the file.
struct DiskRules;

impl GlobRules for DiskRules {
    fn positive(&self, glob: &str, paths: &impl SortedPaths) -> Result<Option<GlobEntries>> {
        let entries = parse_group(&[glob])?
            .0
            .into_iter()
            .map(|entry| EntryMatches {
                pattern: entry.below.is_pattern(),
                ids: below(paths, &entry.root)
                    .map(|i| i as u32)
                    .filter(|&id| {
                        paths.visible_from(id) <= entry.root.len() && entry.matches(paths.path(id))
                    })
                    .collect(),
                root: entry.root,
            })
            .collect();
        Ok(Some(GlobEntries { entries, cost: 0 }))
    }

    fn negative(&self, glob: &str, paths: &impl SortedPaths) -> Result<Option<Excluded>> {
        let mut ids = Vec::new();
        for n in parse_group(&[glob])?.1 {
            let root = n.root.as_str();
            ids.extend(
                exact(paths, root)
                    .into_iter()
                    .chain(below(paths, root))
                    .map(|i| i as u32)
                    .filter(|&id| n.excludes(paths.path(id))),
            );
        }
        ids.sort_unstable();
        ids.dedup();
        Ok(Some(Excluded { ids, cost: 0 }))
    }

    fn negations(&self, glob: &str) -> Result<Vec<Negation>> {
        Ok(parse_group(&[glob])?.1)
    }
}

/// Files on disk sorted by path, with each glob's matches kept beside them.
/// A walked listing serves one call and knows which directories it read;
/// a kept one is the ignored index's files, served while its watch keeps
/// them current, and each call says which directories it may answer for.
pub(crate) struct DiskListing {
    files: Vec<ListedFile>,
    /// The directories the walk read: `None` for a kept listing.
    walked: Option<HashSet<String>>,
    /// Every directory above an entry the walk met whose listed name is not
    /// its own (see `disk_relative_path`). The listing leaves such entries
    /// out, so it does not answer for these directories.
    odd_under: HashSet<String>,
    pub(super) counts: ListingCounts,
    matches: GlobMatches,
}

impl SortedPaths for DiskListing {
    fn len(&self) -> usize {
        self.files.len()
    }

    fn path(&self, id: u32) -> &str {
        &self.files[id as usize].path
    }

    fn visible_from(&self, id: u32) -> usize {
        self.files[id as usize].visible_from
    }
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
    /// A walk that skips nothing, for tests.
    #[cfg(test)]
    pub(crate) fn walk(
        workspace_root: &Path,
        roots: HashSet<&str>,
        tracked: HashSet<&str>,
    ) -> Result<Self> {
        Self::walk_skipping(workspace_root, roots, tracked, &[])
    }

    /// One walk of `roots`, not entering the ignored index's skipped
    /// directories, so only `IgnoredIndex::listing` calls it. Each of
    /// `tracked` the walk does not find is kept too: an exact read the file
    /// map vouches for may be absent on disk.
    pub(crate) fn walk_skipping(
        workspace_root: &Path,
        roots: HashSet<&str>,
        tracked: HashSet<&str>,
        skip: &[String],
    ) -> Result<Self> {
        let mut listing = Self::walk_with_metadata(workspace_root, roots, skip, |path| {
            std::fs::metadata(path).ok()
        })?;
        let mut extra: Vec<_> = tracked
            .into_iter()
            .filter(|path| exact(&listing, path).is_none())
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
            odd_under: HashSet::new(),
            counts: ListingCounts::default(),
            matches: GlobMatches::default(),
        }
    }

    fn walk_with_metadata(
        workspace_root: &Path,
        roots: HashSet<&str>,
        skip: &[String],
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
        let odd = Mutex::new(Vec::new());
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
                skip,
                rayon::current_num_threads(),
                |entry| {
                    if !entry.exact {
                        // Its name could pass for a real path, such as a raw `\`
                        // for a directory, so it must not be matched or reached.
                        odd.lock().push(entry.full.to_path_buf());
                        return None;
                    }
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
        let mut odd_under = HashSet::new();
        for full in odd.into_inner() {
            odd_under.extend(
                full.ancestors()
                    .skip(1)
                    .map_while(|dir| disk_relative_path(workspace_root, dir))
                    .filter_map(|(dir, exact)| exact.then(|| dir.into_owned())),
            );
        }
        counts.files = files.len();
        counts.scan_seconds = timer.elapsed().as_secs_f64();
        Ok(Self {
            files,
            walked: Some(directory_roots),
            odd_under,
            counts,
            matches: GlobMatches::default(),
        })
    }

    /// What a walk from `dir` saw, when this listing walked it.
    pub(super) fn walked_from<'a>(&'a self, dir: &'a str) -> Option<impl Iterator<Item = &'a str>> {
        let answers = self.walked.as_ref()?.contains(dir) && !self.odd_under.contains(dir);
        answers.then(|| {
            self.files[below(self, dir)]
                .iter()
                .filter(move |file| file.visible_from <= dir.len())
                .map(|file| file.path.as_str())
        })
    }

    /// What a walked listing found at `root`. A kept listing cannot say, nor
    /// can a walked one for a directory holding an odd name.
    pub(super) fn walked_state(&self, root: &str) -> Option<RootState> {
        let walked = self.walked.as_ref()?;
        if self.odd_under.contains(root) {
            return None;
        }
        let found_file =
            exact(self, root).is_some_and(|id| self.files[id].visible_from != usize::MAX);
        Some(if found_file {
            RootState::File
        } else if walked.contains(root) {
            RootState::Listed
        } else {
            RootState::Missing
        })
    }

    /// The files a group matches, see `GlobMatches::resolve`.
    pub(super) fn resolve(
        &self,
        globs: &[impl AsRef<str>],
        project_roots: &[String],
        tracked: PathPredicate,
        state: &dyn Fn(&str) -> Option<RootState>,
        call: &CallMatches,
    ) -> Result<Option<Resolved>> {
        self.matches
            .resolve(self, &DiskRules, globs, project_roots, tracked, state, call)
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
            files: super::glob_matches::ordered(self, &resolved)
                .into_iter()
                .map(|(path, _)| path.to_owned())
                .collect(),
        })
    }

    #[cfg(test)]
    pub(super) fn cached_globs(&self) -> usize {
        self.matches.len()
    }
}

#[cfg(test)]
mod tests {
    use super::super::{NOTHING_TRACKED, Source, expand_globs};
    use super::*;
    use crate::native::walker::disk_relative_path;
    use crate::native::workspace::ignored_index::IgnoredIndex;
    use assert_fs::TempDir;

    #[cfg(unix)]
    #[test]
    fn a_raw_backslash_is_listed_by_the_ordinary_expansion_and_aliases_no_root() -> Result<()> {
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
        // The raw name lists as "pkg/a/b", so it must not count as a file
        // at the directory root of that name.
        for glob in ["pkg/a/b/*.js", "pkg/a/b"] {
            let expected = vec!["pkg/a/b/x.js"];
            assert_eq!(listing.paths(&[glob], &[], &|_| false)?.files, expected);
            assert_eq!(expand_globs(&[glob], &[], &source)?.files, expected);
        }
        assert_eq!(
            expand_globs(&["pkg/**/*"], &[], &source)?.files,
            ["pkg/a/b", "pkg/a/b/x.js"]
        );
        assert_eq!(listing.walked_state("pkg"), None);
        assert!(listing.walked_from("pkg").is_none());
        Ok(())
    }

    // macOS refuses a name that is not UTF-8.
    #[cfg(target_os = "linux")]
    #[test]
    fn a_non_utf8_name_is_listed_lossily_by_the_ordinary_expansion() -> Result<()> {
        use std::ffi::OsStr;
        use std::os::unix::ffi::OsStrExt;

        let temp = TempDir::new()?;
        let workspace = temp.path();
        std::fs::create_dir_all(workspace.join("pkg"))?;
        std::fs::create_dir_all(workspace.join("other"))?;
        std::fs::write(workspace.join("pkg/ok.js"), "ok")?;
        std::fs::write(
            workspace.join(OsStr::from_bytes(b"pkg/name-\xff.js")),
            "odd",
        )?;
        std::fs::write(workspace.join("other/y.js"), "y")?;
        let listing = DiskListing::walk(
            workspace,
            ["pkg", "other"].into_iter().collect(),
            HashSet::new(),
        )?;
        let source = Source::fileset_from_disk(workspace);
        assert_eq!(
            expand_globs(&["pkg/**/*.js"], &[], &source)?.files,
            ["pkg/name-\u{fffd}.js", "pkg/ok.js"]
        );
        assert_eq!(listing.walked_state("pkg"), None);
        assert_eq!(listing.walked_state(""), None);
        assert_eq!(
            listing.paths(&["other/**/*.js"], &[], &|_| false)?.files,
            expand_globs(&["other/**/*.js"], &[], &source)?.files
        );
        Ok(())
    }

    #[test]
    fn a_walk_names_an_entry_lossily_with_slashes_and_says_when_it_is_not_its_own() {
        let root = Path::new("workspace");
        let name = |path: &Path| {
            disk_relative_path(root, path).map(|(name, exact)| (name.into_owned(), exact))
        };
        let valid = root.join("pkg/name-\u{fffd}");
        assert_eq!(name(&valid), Some(("pkg/name-\u{fffd}".into(), true)));
        #[cfg(unix)]
        {
            use std::ffi::OsStr;
            use std::os::unix::ffi::OsStrExt;

            let invalid = root.join(OsStr::from_bytes(b"pkg/name-\xff"));
            assert_eq!(name(&invalid), Some(("pkg/name-\u{fffd}".into(), false)));
            assert_eq!(
                name(&root.join(r"pkg/a\b")),
                Some(("pkg/a/b".into(), false))
            );
        }
        assert_eq!(name(Path::new("elsewhere/x")), None);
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
                DiskListing::walk_with_metadata(workspace, roots, &[], |path| {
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
            assert_eq!(listing.cached_globs(), globs.len());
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
        assert_eq!(listing.cached_globs(), 1);
        Ok(())
    }

    #[test]
    fn one_listing_skips_a_configured_cache_but_reads_a_root_inside_it() -> Result<()> {
        let temp = TempDir::new()?;
        let workspace = temp.path();
        for file in ["tmp/keep.txt", "tmp/nx-cache/h1/code"] {
            std::fs::create_dir_all(workspace.join(file).parent().unwrap())?;
            std::fs::write(workspace.join(file), "sample")?;
        }
        let skipped = ["tmp/nx-cache".to_string()];
        let listing = DiskListing::walk_skipping(
            workspace,
            ["tmp", "tmp/nx-cache"].into_iter().collect(),
            HashSet::new(),
            &skipped,
        )?;
        let index = IgnoredIndex::new(None).skipping(&skipped);
        let source = index.disk_source(workspace, NOTHING_TRACKED);
        for (globs, expected) in [
            (["tmp/**"], vec!["tmp/keep.txt"]),
            (["tmp/nx-cache/**"], vec!["tmp/nx-cache/h1/code"]),
        ] {
            assert_eq!(listing.paths(&globs, &[], &|_| false)?.files, expected);
            assert_eq!(expand_globs(&globs, &[], &source)?.files, expected);
        }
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
        Ok(())
    }
}
