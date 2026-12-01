//! One hash call's disk-backed groups resolved from a single listing: walked
//! by the ignored index for the call, or kept by it while its watch runs.
//! Each listed file is read at most once for the call.
use super::super::MIN_BATCH_GROUPS;
use super::entries::{Negation, Positive};
use super::glob_matches::{CallMatches, Resolved, RootState, SortedPaths, ordered};
use super::listing::{DiskListing, MIN_DISK_CHUNK_SIZE, MIN_PARALLEL_DISK_OPS};
use super::{FilesExpansion, parse_group};
use anyhow::Result;
use dashmap::{DashMap, mapref::entry::Entry};
use hashbrown::{HashMap, HashSet};
use once_cell::sync::OnceCell;
use parking_lot::Mutex;
use rayon::prelude::*;
use std::path::Path;
use std::sync::{Arc, OnceLock};

use crate::native::glob::expand_literal_braces;
use crate::native::tasks::types::{HashInstruction, HashPlans};
use crate::native::utils::path::{escapes_workspace, parent_dirs};
use crate::native::walker::{DiskWalkIgnores, PathPredicate, is_normalized_disk_root};
use crate::native::workspace::ignored_index::IgnoredIndex;

#[derive(Default)]
struct Read {
    content: OnceLock<Option<String>>,
    reading: Mutex<()>,
}

type DirectoryListings = DashMap<(String, Vec<String>), Arc<OnceCell<Vec<String>>>>;

pub(crate) struct DiskBatch {
    listing: Arc<DiskListing>,
    /// What each root the listing answers for is. A group reading from any
    /// other root expands the ordinary way.
    roots: HashMap<String, RootState>,
    // One per listed file, by id.
    reads: Vec<Read>,
    pruned_listings: DirectoryListings,
    call: CallMatches,
}

/// The distinct disk-backed groups `plans` hash.
fn disk_groups(plans: &HashPlans) -> Vec<u32> {
    use crate::native::tasks::plan::{Plan, kind};
    let disk: Vec<_> = plans
        .plans
        .values()
        .filter(|p| p.has(kind::DISK))
        .map(|p| p.only(kind::DISK))
        .collect();
    Plan::union_ids(&disk)
}

impl DiskBatch {
    /// The plans' groups resolved from one walk of their roots. A group whose
    /// `!` glob would prune that walk keeps its own pruned walk, unless another
    /// group's walk already covers its roots.
    pub(crate) fn walked(
        workspace: &Path,
        plans: &HashPlans,
        is_tracked: PathPredicate,
        index: &IgnoredIndex,
    ) -> Result<Option<Self>> {
        let timer = std::time::Instant::now();
        let ids = disk_groups(plans);
        // For a few distinct instructions retain the index's ordinary
        // pruned expansion. Older plans in the same pool do not affect this choice.
        if ids.len() < MIN_BATCH_GROUPS {
            return Ok(None);
        }
        let ignores = DiskWalkIgnores::new()?;
        // `None` for a glob the ordinary expansion must handle: it reports a
        // malformed one, and keeps a noncanonical root's original spelling.
        let mut positives_by_glob = HashMap::<Arc<str>, Option<Vec<Positive>>>::new();
        let mut skip_roots_by_glob = HashMap::<Arc<str>, Vec<String>>::new();
        let mut skip_is_dir = HashMap::new();
        let mut group_globs = HashSet::new();
        let mut groups = 0;
        for id in ids {
            let instruction = plans.pool.get(id);
            let HashInstruction::IgnoredFileSet { globs, .. } = instruction.value() else {
                continue;
            };
            let positives = globs.iter().filter(|glob| !glob.starts_with('!'));
            let unparsed = positives.clone().any(|glob| {
                positives_by_glob
                    .entry(glob.clone())
                    .or_insert_with(|| {
                        let (entries, _) = parse_group(&[glob]).ok()?;
                        entries
                            .iter()
                            .all(|entry| is_normalized_disk_root(&entry.root))
                            .then_some(entries)
                    })
                    .is_none()
            });
            if unparsed {
                continue;
            }
            let entries = positives
                .clone()
                .flat_map(|glob| positives_by_glob[glob].iter().flatten());
            let walk_roots = std::cell::OnceCell::new();
            if globs
                .iter()
                .filter(|glob| glob.starts_with('!'))
                .any(|glob| {
                    let dirs = skip_roots_by_glob.entry(glob.clone()).or_insert_with(|| {
                        expand_literal_braces(glob)
                            .iter()
                            .filter_map(|expanded| Negation::possible_skip_root(expanded))
                            .collect()
                    });
                    // An excluded file cannot prune a traversal. Drop it from
                    // further group checks once a relevant walk has probed it.
                    dirs.retain(|dir| skip_is_dir.get(dir) != Some(&false));
                    dirs.iter().any(|dir| {
                        let roots: &HashSet<_> = walk_roots
                            .get_or_init(|| entries.clone().map(|e| e.root.as_str()).collect());
                        (roots.contains("") || parent_dirs(dir).any(|p| roots.contains(p)))
                            && *skip_is_dir.entry(dir.clone()).or_insert_with(|| {
                                let path = workspace.join(dir);
                                !escapes_workspace(Path::new(dir))
                                    && !ignores.skips(&path)
                                    && std::fs::symlink_metadata(path)
                                        .is_ok_and(|meta| meta.is_dir())
                            })
                    })
                })
            {
                continue;
            }
            groups += 1;
            group_globs.extend(positives.cloned());
        }
        if groups < MIN_BATCH_GROUPS {
            return Ok(None);
        }
        let mut roots = HashSet::new();
        let mut tracked_literals = HashSet::new();
        for glob in &group_globs {
            for positive in positives_by_glob[glob].iter().flatten() {
                // An upfront exact tracked file already has a workspace hash.
                if positive.below.is_pattern() || !is_tracked(&positive.root) {
                    roots.insert(positive.root.as_str());
                } else {
                    tracked_literals.insert(positive.root.as_str());
                }
            }
        }

        let preparation = timer.elapsed().as_secs_f64();
        let listing = index.listing(workspace, roots.clone(), tracked_literals)?;
        let counts = &listing.counts;
        tracing::debug!(target: "nx::native::tasks::task_hasher",
            "disk listing: {} roots, {} directory reads, {} files in {:.3}s (+ {:.3}s setup)",
            counts.requested_roots, counts.read_dir_calls, counts.files,
            counts.scan_seconds, preparation);
        let roots = roots
            .into_iter()
            .filter_map(|root| Some((root.to_owned(), listing.walked_state(root)?)))
            .collect();
        Ok(Some(Self::over(listing, roots)))
    }

    /// The plans' groups resolved from the listing the ignored index keeps
    /// while its watch runs, as `expand_globs` over its listings would.
    pub(crate) fn kept(
        workspace_root: &Path,
        plans: &HashPlans,
        index: &IgnoredIndex,
        in_place: &DashMap<String, bool>,
    ) -> Option<Self> {
        let mut seen = HashSet::new();
        let mut roots = HashSet::new();
        for id in disk_groups(plans) {
            if let HashInstruction::IgnoredFileSet { globs, .. } = plans.pool.get(id).value() {
                for glob in globs.iter().filter(|glob| !glob.starts_with('!')) {
                    if seen.insert(glob.clone()) {
                        roots.extend(
                            expand_literal_braces(glob)
                                .iter()
                                .map(|e| Positive::root_of(e)),
                        );
                    }
                }
            }
        }
        if roots.is_empty() {
            return None;
        }
        let roots = kept_roots(workspace_root, roots, index, in_place);
        Some(Self::over(index.member_listing(), roots))
    }

    fn over(listing: Arc<DiskListing>, roots: HashMap<String, RootState>) -> Self {
        Self {
            reads: (0..listing.len()).map(|_| Read::default()).collect(),
            listing,
            roots,
            pruned_listings: DirectoryListings::new(),
            call: CallMatches::default(),
        }
    }

    /// Keep a single filtered walk cheap. If other groups request the same
    /// traversal, share the pruned listing and apply their individual matchers.
    pub(crate) fn list_pruned_directory(
        &self,
        dir: &str,
        skip: &[String],
        accept: PathPredicate,
        read: impl Fn(PathPredicate) -> Option<Vec<String>>,
    ) -> Option<Vec<String>> {
        // Another group may already have required the full walk from this directory.
        if skip.is_empty()
            && let Some(walked) = self.listing.walked_from(dir)
        {
            return Some(
                walked
                    .filter(|path| accept(path))
                    .map(str::to_owned)
                    .collect(),
            );
        }
        let mut skipped = skip.to_vec();
        skipped.sort_unstable();
        skipped.dedup();
        let listing = match self.pruned_listings.entry((dir.to_owned(), skipped)) {
            Entry::Vacant(slot) => {
                slot.insert(Arc::new(OnceCell::new()));
                return read(accept);
            }
            Entry::Occupied(slot) => Arc::clone(slot.get()),
        };
        let files = listing.get_or_try_init(|| read(&|_| true).ok_or(())).ok()?;
        Some(files.iter().filter(|path| accept(path)).cloned().collect())
    }

    fn hash_of(&self, id: u32, read: &impl Fn(&str) -> Option<String>) -> Option<&str> {
        let slot = &self.reads[id as usize];
        slot.content
            .get()
            .unwrap_or_else(|| {
                let _reading = slot.reading.lock();
                slot.content.get_or_init(|| read(self.listing.path(id)))
            })
            .as_deref()
    }

    fn prefetch_content(
        &self,
        ids: &[u32],
        tracked: PathPredicate,
        read: &(impl Fn(&str) -> Option<String> + Sync),
    ) {
        if ids.len() < MIN_PARALLEL_DISK_OPS || rayon::current_num_threads() == 1 {
            return;
        }
        let pending: Vec<_> = ids
            .iter()
            .copied()
            .filter(|&id| {
                self.reads[id as usize].content.get().is_none() && !tracked(self.listing.path(id))
            })
            .collect();
        if pending.len() < MIN_PARALLEL_DISK_OPS {
            return;
        }
        pending
            .into_par_iter()
            .with_min_len(MIN_DISK_CHUNK_SIZE)
            .for_each(|id| {
                let slot = &self.reads[id as usize];
                // If an overlapping group is reading this file, keep working
                // through the remaining files. The ordered fold can wait later.
                if let Some(_reading) = slot.reading.try_lock() {
                    slot.content.get_or_init(|| read(self.listing.path(id)));
                }
            });
    }

    /// The files a group matches. `None` sends the group the ordinary way: it
    /// reads from a root the batch does not answer for, or a glob does not
    /// parse.
    fn resolve(
        &self,
        globs: &[impl AsRef<str>],
        project_roots: &[String],
        tracked: PathPredicate,
    ) -> Option<Resolved> {
        let state = |root: &str| self.roots.get(root).copied();
        self.listing
            .resolve(globs, project_roots, tracked, &state, &self.call)
            .ok()?
    }

    /// Each file's hash, from this call's read of it when the listing holds it.
    fn hashed<'a>(
        &'a self,
        resolved: &'a Resolved,
        tracked: PathPredicate,
        read: &'a (impl Fn(&str) -> Option<String> + Sync),
    ) -> impl Iterator<Item = (&'a str, Option<std::borrow::Cow<'a, str>>)> {
        self.prefetch_content(&resolved.ids, tracked, read);
        ordered(&*self.listing, resolved)
            .into_iter()
            .map(move |(path, id)| {
                let hash = match id {
                    Some(id) => self.hash_of(id, read).map(std::borrow::Cow::Borrowed),
                    None => read(path).map(std::borrow::Cow::Owned),
                };
                (path, hash)
            })
    }

    pub(crate) fn file_hashes(
        &self,
        globs: &[impl AsRef<str>],
        project_roots: &[String],
        tracked: PathPredicate,
        read: impl Fn(&str) -> Option<String> + Sync,
    ) -> Option<Vec<(String, String)>> {
        let resolved = self.resolve(globs, project_roots, tracked)?;
        Some(
            self.hashed(&resolved, tracked, &read)
                .filter_map(|(path, hash)| Some((path.to_owned(), hash?.into_owned())))
                .collect(),
        )
    }

    pub(crate) fn paths(
        &self,
        globs: &[impl AsRef<str>],
        project_roots: &[String],
        tracked: PathPredicate,
    ) -> Option<FilesExpansion> {
        let resolved = self.resolve(globs, project_roots, tracked)?;
        Some(FilesExpansion {
            files: ordered(&*self.listing, &resolved)
                .into_iter()
                .map(|(path, _)| path.to_owned())
                .collect(),
        })
    }

    pub(crate) fn hash(
        &self,
        globs: &[impl AsRef<str>],
        project_roots: &[String],
        tracked: PathPredicate,
        read: impl Fn(&str) -> Option<String> + Sync,
        collect_inputs: bool,
    ) -> Option<(String, Vec<String>)> {
        let resolved = self.resolve(globs, project_roots, tracked)?;
        let mut hash = xxhash_rust::xxh3::Xxh3::new();
        let mut inputs = Vec::new();
        for (path, value) in self.hashed(&resolved, tracked, &read) {
            if collect_inputs {
                inputs.push(path.to_owned());
            }
            if let Some(value) = value {
                hash.update(path.as_bytes());
                hash.update(value.as_bytes());
            }
        }
        Some((hash.digest().to_string(), inputs))
    }
}

/// Classes each root once: missing, a file, or a directory the index's
/// listing answers for once it is listed. The rest are unlisted.
fn kept_roots(
    workspace_root: &Path,
    roots: HashSet<String>,
    index: &IgnoredIndex,
    in_place: &DashMap<String, bool>,
) -> HashMap<String, RootState> {
    let class = |root: &str| match std::fs::metadata(workspace_root.join(root)) {
        Err(_) => RootState::Missing,
        Ok(meta) if meta.is_file() => RootState::File,
        Ok(_)
            if is_normalized_disk_root(root)
                && index.can_list(workspace_root, root, Some(in_place)) =>
        {
            RootState::Listed
        }
        Ok(_) => RootState::Unlisted,
    };
    let mut roots: HashMap<String, RootState> = roots
        .into_par_iter()
        .map(|root| {
            let state = class(&root);
            (root, state)
        })
        .collect();
    // Walk the widest first: a directory inside another is listed by its walk.
    let unsettled: Vec<String> = {
        let wanted: HashSet<&str> = roots
            .iter()
            .filter(|(_, state)| **state == RootState::Listed)
            .map(|(root, _)| root.as_str())
            .collect();
        let (inner, outer): (Vec<&str>, Vec<&str>) = wanted.iter().partition(|root| {
            parent_dirs(root)
                .chain((!root.is_empty()).then_some(""))
                .any(|dir| wanted.contains(dir))
        });
        [outer, inner]
            .into_iter()
            .flat_map(|level| {
                level
                    .into_par_iter()
                    .filter(|root| !index.ensure_listed(workspace_root, root))
                    .map(str::to_owned)
                    .collect::<Vec<_>>()
            })
            .collect()
    };
    for root in unsettled {
        roots.insert(root, RootState::Unlisted);
    }
    roots
}

#[cfg(test)]
mod tests {
    use super::super::{Source, expand_globs};
    use super::*;
    use crate::native::workspace::ignored_index::Watch;
    use assert_fs::TempDir;

    /// A batch over one walk of `roots`, answering for each of them.
    fn walked(workspace: &Path, roots: &[&str]) -> Result<DiskBatch> {
        let listing =
            DiskListing::walk(workspace, roots.iter().copied().collect(), HashSet::new())?;
        let states = roots
            .iter()
            .filter_map(|root| Some((root.to_string(), listing.walked_state(root)?)))
            .collect();
        Ok(DiskBatch::over(Arc::new(listing), states))
    }

    #[test]
    fn large_disk_groups_read_cold_files_in_parallel_and_share_results() -> Result<()> {
        use crate::native::tasks::hashers::fold_file_hashes;
        use crate::native::test_utils::hash_plans;
        use std::sync::atomic::{AtomicUsize, Ordering::Relaxed};
        use std::time::Duration;

        let temp = TempDir::new()?;
        let workspace = temp.path();
        let paths: Vec<_> = (0..128).map(|i| format!("pkg/file-{i:03}.bin")).collect();
        std::fs::create_dir(workspace.join("pkg"))?;
        for path in &paths {
            std::fs::write(workspace.join(path), "sample")?;
        }
        let primary = ["pkg/*.bin", "!pkg/file-127.bin"];
        let overlap = ["pkg/*.bin", "!pkg/file-126.bin", "!pkg/file-127.bin"];
        let instruction = |group: &[&str]| {
            HashInstruction::ignored_files(group.iter().map(|glob| glob.to_string()).collect())
        };
        let names: Vec<_> = (0..MIN_BATCH_GROUPS - 1)
            .map(|i| format!("task-{i}"))
            .collect();
        let mut tasks: Vec<_> = names
            .iter()
            .map(|name| {
                (
                    name.as_str(),
                    vec![HashInstruction::ignored_files(vec![format!("out/{name}")])],
                )
            })
            .collect();
        tasks.push(("primary", vec![instruction(&primary)]));
        tasks.push(("overlap", vec![instruction(&overlap)]));
        let plans = hash_plans(&tasks);
        plans.pool.intern(instruction(&["deferred/**"]));
        std::fs::create_dir(workspace.join("deferred"))?;
        std::fs::write(workspace.join("deferred/output"), "producer output")?;
        let pool = rayon::ThreadPoolBuilder::new().num_threads(4).build()?;
        let expected: Vec<_> = paths[1..127]
            .iter()
            .map(|path| (path.clone(), "content-hash".to_owned()))
            .collect();
        let expected_hash = fold_file_hashes(expected.iter().map(|(path, hash)| (path, hash)));

        for (known, overlap_reads) in [(false, false), (false, true), (true, false)] {
            let tracked = &|_: &str| known;
            let index = IgnoredIndex::new(None);
            let batch = pool
                .install(|| DiskBatch::walked(workspace, &plans, tracked, &index))?
                .unwrap();
            assert!(batch.listing.walked_from("deferred").is_none());
            assert!(batch.paths(&["deferred/**"], &[], tracked).is_none());
            let workers = AtomicUsize::new(0);
            let calls = [const { AtomicUsize::new(0) }; 128];
            let read = |path: &str| {
                let idx: usize = path["pkg/file-".len()..]
                    .trim_end_matches(".bin")
                    .parse()
                    .unwrap();
                calls[idx].fetch_add(1, Relaxed);
                workers.fetch_or(1 << rayon::current_thread_index().unwrap(), Relaxed);
                if !known {
                    // Give Rayon work to steal without asserting on elapsed time.
                    std::thread::sleep(Duration::from_millis(1));
                }
                (idx != 0).then(|| "content-hash".to_owned())
            };
            let hash = || batch.hash(&primary, &[], tracked, read, true);
            let recorded = || batch.file_hashes(&overlap, &[], tracked, read);
            let (hashed, recorded) = pool.install(|| {
                if overlap_reads {
                    rayon::join(hash, recorded)
                } else {
                    let hashed = hash();
                    (hashed, recorded())
                }
            });
            let (digest, inputs) = hashed.unwrap();
            assert_eq!(digest, expected_hash);
            assert_eq!(inputs, paths[..127]);
            assert_eq!(recorded.unwrap(), expected[..125]);
            assert!(calls[..127].iter().all(|count| count.load(Relaxed) == 1));
            assert_eq!(calls[127].load(Relaxed), 0);
            if !overlap_reads {
                assert_eq!(workers.load(Relaxed).count_ones() > 1, !known);
            }
        }
        Ok(())
    }

    #[test]
    fn repeated_pruned_walks_share_only_the_listing_for_the_same_skips() -> Result<()> {
        use crate::native::walker::read_directory;
        let temp = TempDir::new()?;
        let root = temp.path();
        std::fs::create_dir_all(root.join("pkg/nested"))?;
        for path in ["pkg/a.js", "pkg/b.ts", "pkg/nested/c.js"] {
            std::fs::write(root.join(path), "")?;
        }
        let walks = std::cell::Cell::new(0);
        let list = |batch: &DiskBatch, skip: &[String], suffix: &str| {
            let mut paths = batch
                .list_pruned_directory("pkg", skip, &|p| p.ends_with(suffix), |accept| {
                    walks.set(walks.get() + 1);
                    read_directory(root, "pkg", accept, skip)
                })
                .unwrap();
            paths.sort();
            paths
        };
        let batch = walked(root, &[])?;
        let skip = ["pkg/nested".to_string()];
        assert_eq!(list(&batch, &skip, ".js"), ["pkg/a.js"]);
        assert_eq!(list(&batch, &skip, ".ts"), ["pkg/b.ts"]);
        assert_eq!(list(&batch, &skip, ".js"), ["pkg/a.js"]);
        assert_eq!(walks.get(), 2);
        assert_eq!(list(&batch, &[], ".js"), ["pkg/a.js", "pkg/nested/c.js"]);
        assert_eq!(walks.get(), 3);
        std::fs::write(root.join("pkg/new.js"), "")?;
        let next = walked(root, &[])?;
        assert_eq!(list(&next, &skip, ".js"), ["pkg/a.js", "pkg/new.js"]);
        let shared = walked(root, &["pkg"])?;
        assert_eq!(list(&shared, &[], ".ts"), ["pkg/b.ts"]);
        assert_eq!(walks.get(), 4);
        Ok(())
    }

    #[test]
    fn groups_with_existing_excluded_subtrees_keep_the_pruned_walk() -> Result<()> {
        use crate::native::test_utils::hash_plans;

        let temp = TempDir::new()?;
        let workspace = temp.path();
        for dir in ["pkg/excluded", "apps/nested", "plain"] {
            std::fs::create_dir_all(workspace.join(dir))?;
        }
        std::fs::write(
            workspace.join("pkg/excluded/index.js"),
            "explicitly requested",
        )?;
        std::fs::write(workspace.join("plain/file.js"), "excluded file")?;
        std::fs::write(workspace.join("apps/main.js"), "owner")?;
        std::fs::write(workspace.join("apps/nested/inner.js"), "nested project")?;
        let negative_subtree = ["pkg/**/*", "!pkg/{excluded,absent}/**"];
        let nested_project = ["apps/**/*"];
        let nested_roots = ["apps".to_string(), "apps/nested".to_string()];
        let negative_file = ["plain/**", "!plain/file.js"];
        let unrelated = ["plain/**", "!pkg/excluded/**"];
        let explicit = ["pkg/excluded/**"];
        let instruction = |globs: &[&str]| {
            HashInstruction::ignored_files(globs.iter().map(|g| g.to_string()).collect())
        };
        let names: Vec<_> = (0..MIN_BATCH_GROUPS).map(|i| format!("task-{i}")).collect();
        let mut plans: Vec<_> = names
            .iter()
            .map(|name| {
                (
                    name.as_str(),
                    vec![HashInstruction::ignored_files(vec![format!(
                        "dist/{name}/**"
                    )])],
                )
            })
            .collect();
        plans.push((
            "sample",
            vec![
                instruction(&negative_subtree),
                HashInstruction::IgnoredFileSet {
                    globs: Arc::from([Arc::from(nested_project[0])]),
                    project_roots: nested_roots.to_vec(),
                    from_ultracache: false,
                },
                instruction(&negative_file),
                instruction(&unrelated),
                instruction(&explicit),
            ],
        ));
        let plans = hash_plans(&plans);
        let index = IgnoredIndex::new(None);
        let batch = DiskBatch::walked(workspace, &plans, &|_| false, &index)?.unwrap();
        let paths = |globs: &[&str], roots: &[String]| {
            batch.paths(globs, roots, &|_| false).map(|e| e.files)
        };
        assert_eq!(paths(&negative_subtree, &[]), None);
        assert_eq!(paths(&negative_file, &[]), Some(vec![]));
        assert_eq!(
            paths(&unrelated, &[]),
            Some(vec!["plain/file.js".to_string()])
        );
        assert_eq!(
            paths(&explicit, &[]),
            Some(vec!["pkg/excluded/index.js".to_string()])
        );
        // The nested project's files stay its own, as in the ordinary expansion.
        let source = Source::fileset_from_disk(workspace);
        let ordinary = expand_globs(&nested_project, &nested_roots, &source)?.files;
        assert_eq!(ordinary, ["apps/main.js"]);
        assert_eq!(paths(&nested_project, &nested_roots), Some(ordinary));
        assert_eq!(batch.listing.counts.read_dir_calls, 4);
        Ok(())
    }

    #[test]
    fn shared_ids_match_independent_hash_and_paths_for_learned_and_declared_groups() -> Result<()> {
        use crate::native::tasks::hashers::hash_files;
        use crate::native::workspace::ignored_index::RunStage;
        let temp = TempDir::new()?;
        let root = temp.path();
        std::fs::create_dir_all(root.join("p/nested"))?;
        for f in [
            "a.ts",
            "a.spec.ts",
            "a.d.ts",
            ".env",
            "b.css",
            "nested/b.ts",
        ] {
            std::fs::write(root.join("p").join(f), f)?;
        }
        let source = Source::fileset_from_disk(root);
        let reference = IgnoredIndex::new(None);
        let batch = walked(root, &["p", "p/a.spec.ts", "p/missing.ts"])?;
        let known = |p: &str| std::fs::read_to_string(root.join(p)).ok();
        let nested = ["p".to_string(), "p/nested".to_string()];
        for scope in [&[][..], &nested[..]] {
            for neg in [
                "!p/**/*.ts",
                "!p/**/*.{spec.ts,d.ts}",
                "!p/nested/**",
                "!p/.env",
                "!p/**/*",
            ] {
                for positive in ["p/**/*", "p/**/*.{ts,css}", "p/a.spec.ts", "p/missing.ts"] {
                    let group = [positive.to_string(), neg.to_string()];
                    let old = expand_globs(&group, scope, &source)?;
                    let expected =
                        hash_files(root, &old, known, &reference, RunStage::ATaskMayHaveWritten);
                    let actual = batch.hash(&group, scope, &|_| false, known, true);
                    assert_eq!(actual, Some((expected, old.files)), "{group:?} {scope:?}");
                }
            }
        }
        Ok(())
    }

    fn workspace() -> Result<TempDir> {
        let temp = TempDir::new()?;
        for file in [
            "pkg/a.js",
            "pkg/a.ts",
            "pkg/b.css",
            "pkg/nested/c.js",
            "pkg/nested/proj/d.js",
            "pkg/node_modules/x/e.js",
            "pkg-tests/f.js",
            "dist/out.js",
            "unwatched/g.js",
            "lone.txt",
        ] {
            let path = temp.path().join(file);
            std::fs::create_dir_all(path.parent().unwrap())?;
            std::fs::write(path, file)?;
        }
        #[cfg(unix)]
        std::os::unix::fs::symlink(temp.path().join("pkg"), temp.path().join("linked"))?;
        Ok(temp)
    }

    // Like the daemon's, the watch hears nothing the walk skips.
    fn watched() -> IgnoredIndex {
        IgnoredIndex::new(Some(Watch {
            delivers_under: Arc::new(|dir| {
                !dir.starts_with("unwatched") && !dir.contains("node_modules")
            }),
        }))
    }

    /// `kept` for bare groups: tracks each root, as `register_prefixes`
    /// does, and classes it.
    fn kept(root: &Path, index: &IgnoredIndex, groups: &[&[&str]]) -> DiskBatch {
        let roots: HashSet<String> = groups
            .iter()
            .flat_map(|group| group.iter())
            .filter(|glob| !glob.starts_with('!'))
            .flat_map(|glob| expand_literal_braces(glob))
            .map(|entry| Positive::root_of(&entry))
            .collect();
        for dir in &roots {
            index.track(root, dir);
        }
        let roots = kept_roots(root, roots, index, &DashMap::new());
        DiskBatch::over(index.member_listing(), roots)
    }

    #[test]
    fn kept_groups_resolve_as_the_ordinary_expansion_over_the_same_listings() -> Result<()> {
        let temp = workspace()?;
        let root = temp.path();
        let index = watched();
        let tracked_file = |path: &str| path == "vouched.txt";
        let nested = vec!["pkg".to_owned(), "pkg/nested/proj".to_owned()];
        let cases: Vec<(&[&str], &[String])> = vec![
            (&["pkg/**/*.js"], &[]),
            (&["pkg/**/*.js"], &nested),
            (&["pkg/**/*", "!pkg/nested/**"], &[]),
            (&["pkg/**/*.{js,css}", "!pkg/a.js"], &[]),
            (&["{pkg,dist}/**/*.js"], &[]),
            (&["pkg"], &nested),
            (&["lone.txt"], &[]),
            (&["lone.txt", "!lone.txt"], &[]),
            (&["lone.txt/**/*"], &[]),
            (&["vouched.txt"], &[]),
            (&["vouched.txt", "!*.txt"], &[]),
            (&["missing/**/*.js", "missing.txt"], &[]),
            (&["**/*.css"], &[]),
        ];
        let groups: Vec<&[&str]> = cases.iter().map(|(group, _)| *group).collect();
        let batch = kept(root, &index, &groups);
        let source = Source::fileset(root, &tracked_file, |dir, accept, skip| {
            index.files_under_in(root, dir, is_normalized_disk_root(dir), accept, skip, None)
        });
        for (group, scope) in cases {
            let expected = expand_globs(group, scope, &source)?.files;
            let actual = batch.paths(group, scope, &tracked_file);
            assert_eq!(
                actual.map(|e| e.files),
                Some(expected),
                "{group:?} {scope:?}"
            );
        }
        Ok(())
    }

    #[test]
    fn a_root_no_kept_listing_answers_for_sends_its_group_the_ordinary_way() -> Result<()> {
        let temp = workspace()?;
        let root = temp.path();
        let index = watched();
        let mut groups: Vec<&[&str]> = vec![
            &["pkg/**/*.js"],
            &["unwatched/**/*.js"],
            &["pkg/node_modules/x/**/*.js"],
        ];
        if cfg!(unix) {
            groups.push(&["linked/**/*.js"]);
        }
        let batch = kept(root, &index, &groups);
        assert!(batch.paths(groups[0], &[], &|_| false).is_some());
        for group in &groups[1..] {
            assert!(batch.paths(group, &[], &|_| false).is_none(), "{group:?}");
        }
        // A malformed glob is the ordinary expansion's to report.
        assert!(batch.paths(&["pkg/[z-a]"], &[], &|_| false).is_none());
        Ok(())
    }

    #[test]
    fn the_kept_listing_and_its_matches_last_until_a_file_joins_or_leaves() -> Result<()> {
        let temp = workspace()?;
        let root = temp.path();
        let index = watched();
        let group: &[&str] = &["pkg/**/*.js", "!pkg/nested/**"];
        let files = |batch: &DiskBatch| batch.paths(group, &[], &|_| false).unwrap().files;

        let first = kept(root, &index, &[group]);
        assert_eq!(files(&first), ["pkg/a.js"]);
        let cached = first.listing.cached_globs();

        // A rewrite keeps the membership, so the next call keeps the listing.
        std::fs::write(root.join("pkg/a.js"), "rewritten")?;
        index.note_written(root, "pkg/a.js");
        let second = kept(root, &index, &[group]);
        assert!(Arc::ptr_eq(&first.listing, &second.listing));
        assert_eq!(files(&second), ["pkg/a.js"]);
        assert_eq!(second.listing.cached_globs(), cached);

        std::fs::write(root.join("pkg/new.js"), "new")?;
        index.note_written(root, "pkg/new.js");
        let third = kept(root, &index, &[group]);
        assert!(!Arc::ptr_eq(&second.listing, &third.listing));
        assert_eq!(files(&third), ["pkg/a.js", "pkg/new.js"]);

        std::fs::remove_file(root.join("pkg/a.js"))?;
        index.note_deleted_all(&["pkg/a.js"]);
        let fourth = kept(root, &index, &[group]);
        assert!(!Arc::ptr_eq(&third.listing, &fourth.listing));
        assert_eq!(files(&fourth), ["pkg/new.js"]);
        Ok(())
    }
}
