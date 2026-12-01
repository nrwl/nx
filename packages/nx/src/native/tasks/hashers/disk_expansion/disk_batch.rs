//! One hash call's disk-backed groups that resolve from a single listing the
//! ignored index walks, each listed file read at most once for the call.
use super::super::MIN_BATCH_GROUPS;
use super::entries::{Negation, Positive};
use super::glob_matches::{CallMatches, Resolved, SortedPaths, ordered};
use super::listing::{DiskListing, MIN_DISK_CHUNK_SIZE, MIN_PARALLEL_DISK_OPS};
use super::{FilesExpansion, ProjectScope, parse_group};
use anyhow::{Context, Result};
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
    groups: HashSet<u32>,
    listing: Arc<DiskListing>,
    // One per listed file, by id.
    reads: Vec<Read>,
    pruned_listings: DirectoryListings,
    call: CallMatches,
}

impl DiskBatch {
    pub(crate) fn for_plans(
        workspace: &Path,
        plans: &HashPlans,
        is_tracked: PathPredicate,
        index: &IgnoredIndex,
    ) -> Result<Option<Self>> {
        let timer = std::time::Instant::now();
        use crate::native::tasks::plan::{Plan, kind};
        let disk: Vec<_> = plans
            .plans
            .values()
            .filter(|p| p.has(kind::DISK))
            .map(|p| p.only(kind::DISK))
            .collect();
        let ids = Plan::union_ids(&disk);
        // For a few distinct instructions retain the index's ordinary
        // pruned expansion. Older plans in the same pool do not affect this choice.
        if ids.len() < MIN_BATCH_GROUPS {
            return Ok(None);
        }
        let ignores = DiskWalkIgnores::new()?;
        let mut groups = HashSet::new();
        let mut positives_by_glob = HashMap::<Arc<str>, Vec<Positive>>::new();
        let mut noncanonical = HashSet::new();
        let mut skip_roots_by_glob = HashMap::<Arc<str>, Vec<String>>::new();
        let mut skip_is_dir = HashMap::new();
        let mut group_globs = HashSet::new();
        for id in ids {
            let instruction = plans.pool.get(id);
            if let HashInstruction::IgnoredFileSet {
                globs,
                project_roots,
                ..
            } = instruction.value()
            {
                let positives = globs.iter().filter(|glob| !glob.starts_with('!'));
                for glob in positives.clone() {
                    if !positives_by_glob.contains_key(glob.as_ref()) {
                        // Let the ordinary expansion report malformed entries in their group order.
                        let Ok((entries, _)) = parse_group(&[glob]) else {
                            return Ok(None);
                        };
                        if entries
                            .iter()
                            .any(|entry| !is_normalized_disk_root(&entry.root))
                        {
                            noncanonical.insert(glob.clone());
                        }
                        positives_by_glob.insert(glob.clone(), entries);
                    }
                }
                // The ordinary walker may return noncanonical paths with their original spelling.
                if !noncanonical.is_empty()
                    && positives.clone().any(|g| noncanonical.contains(g.as_ref()))
                {
                    continue;
                }
                let entries = positives.clone().flat_map(|glob| &positives_by_glob[glob]);
                // A nested boundary requires both the owner and a distinct project below it.
                if project_roots.len() > 1 {
                    let scope = ProjectScope::new(project_roots);
                    if entries
                        .clone()
                        .any(|entry| scope.nested_roots(&entry.root).next().is_some())
                    {
                        continue;
                    }
                }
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
                groups.insert(id);
                group_globs.extend(positives.cloned());
            }
        }
        if groups.len() < MIN_BATCH_GROUPS {
            return Ok(None);
        }
        let mut roots = HashSet::new();
        let mut tracked_literals = HashSet::new();
        for glob in group_globs {
            for positive in &positives_by_glob[&glob] {
                // An upfront exact tracked file already has a workspace hash.
                if positive.below.is_pattern() || !is_tracked(&positive.root) {
                    roots.insert(positive.root.as_str());
                } else {
                    tracked_literals.insert(positive.root.as_str());
                }
            }
        }

        let preparation = timer.elapsed().as_secs_f64();
        let listing = index.listing(workspace, roots, tracked_literals)?;
        if listing.has_odd_names() {
            // A group reading where the walk met an odd name expands the
            // ordinary way, which lists that name.
            groups.retain(|&id| {
                let instruction = plans.pool.get(id);
                let HashInstruction::IgnoredFileSet { globs, .. } = instruction.value() else {
                    return false;
                };
                globs
                    .iter()
                    .filter(|glob| !glob.starts_with('!'))
                    .flat_map(|glob| &positives_by_glob[glob])
                    .all(|entry| listing.walked_state(&entry.root).is_some())
            });
        }
        let counts = &listing.counts;
        tracing::debug!(target: "nx::native::tasks::task_hasher",
            "disk listing: {} roots, {} directory reads, {} files in {:.3}s (+ {:.3}s setup)",
            counts.requested_roots, counts.read_dir_calls, counts.files,
            counts.scan_seconds, preparation);
        Ok(Some(Self {
            groups,
            reads: (0..listing.len()).map(|_| Read::default()).collect(),
            listing,
            pruned_listings: DirectoryListings::new(),
            call: CallMatches::default(),
        }))
    }

    pub(crate) fn for_group(&self, id: u32) -> Option<&Self> {
        self.groups.contains(&id).then_some(self)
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

    fn resolve(
        &self,
        globs: &[impl AsRef<str>],
        roots: &[String],
        tracked: PathPredicate,
    ) -> Result<Resolved> {
        let state = |root: &str| self.listing.walked_state(root);
        self.listing
            .resolve(globs, roots, tracked, &state, &self.call)?
            .context("a walked listing answers for every root")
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
        roots: &[String],
        tracked: PathPredicate,
        read: impl Fn(&str) -> Option<String> + Sync,
    ) -> Result<Vec<(String, String)>> {
        let resolved = self.resolve(globs, roots, tracked)?;
        Ok(self
            .hashed(&resolved, tracked, &read)
            .filter_map(|(path, hash)| Some((path.to_owned(), hash?.into_owned())))
            .collect())
    }

    pub(crate) fn paths(
        &self,
        globs: &[impl AsRef<str>],
        roots: &[String],
        tracked: PathPredicate,
    ) -> Result<FilesExpansion> {
        let resolved = self.resolve(globs, roots, tracked)?;
        Ok(FilesExpansion {
            files: ordered(&*self.listing, &resolved)
                .into_iter()
                .map(|(path, _)| path.to_owned())
                .collect(),
        })
    }

    pub(crate) fn hash(
        &self,
        globs: &[impl AsRef<str>],
        roots: &[String],
        tracked: PathPredicate,
        read: impl Fn(&str) -> Option<String> + Sync,
        collect_inputs: bool,
    ) -> Result<(String, Vec<String>)> {
        let resolved = self.resolve(globs, roots, tracked)?;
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
        Ok((hash.digest().to_string(), inputs))
    }
}

#[cfg(test)]
mod tests {
    use super::super::Source;
    use super::*;
    use assert_fs::TempDir;

    fn over(listing: DiskListing) -> DiskBatch {
        DiskBatch {
            groups: HashSet::new(),
            reads: (0..listing.len()).map(|_| Read::default()).collect(),
            listing: Arc::new(listing),
            pruned_listings: DirectoryListings::new(),
            call: CallMatches::default(),
        }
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
                .install(|| DiskBatch::for_plans(workspace, &plans, tracked, &index))?
                .unwrap();
            assert!(batch.listing.walked_from("deferred").is_none());
            let primary_batch = batch
                .for_group(plans.pool.intern(instruction(&primary)))
                .unwrap();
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
            let hash = || primary_batch.hash(&primary, &[], tracked, read, true);
            let recorded = || batch.file_hashes(&overlap, &[], tracked, read);
            let (hashed, recorded) = pool.install(|| {
                if overlap_reads {
                    rayon::join(hash, recorded)
                } else {
                    let hashed = hash();
                    (hashed, recorded())
                }
            });
            let (digest, inputs) = hashed?;
            assert_eq!(digest, expected_hash);
            assert_eq!(inputs, paths[..127]);
            assert_eq!(recorded?, expected[..125]);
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
        let batch = over(DiskListing::walk(root, HashSet::new(), HashSet::new())?);
        let skip = ["pkg/nested".to_string()];
        assert_eq!(list(&batch, &skip, ".js"), ["pkg/a.js"]);
        assert_eq!(list(&batch, &skip, ".ts"), ["pkg/b.ts"]);
        assert_eq!(list(&batch, &skip, ".js"), ["pkg/a.js"]);
        assert_eq!(walks.get(), 2);
        assert_eq!(list(&batch, &[], ".js"), ["pkg/a.js", "pkg/nested/c.js"]);
        assert_eq!(walks.get(), 3);
        std::fs::write(root.join("pkg/new.js"), "")?;
        let next = over(DiskListing::walk(root, HashSet::new(), HashSet::new())?);
        assert_eq!(list(&next, &skip, ".js"), ["pkg/a.js", "pkg/new.js"]);
        let shared = over(DiskListing::walk(
            root,
            ["pkg"].into_iter().collect(),
            HashSet::new(),
        )?);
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
        let negative_subtree = HashInstruction::ignored_files(vec![
            "pkg/**/*".into(),
            "!pkg/{excluded,absent}/**".into(),
        ]);
        let nested_project = HashInstruction::IgnoredFileSet {
            globs: Arc::from([Arc::from("apps/**/*")]),
            project_roots: vec!["apps".into(), "apps/nested".into()],
            from_ultracache: false,
        };
        let negative_file =
            HashInstruction::ignored_files(vec!["plain/**".into(), "!plain/file.js".into()]);
        let unrelated =
            HashInstruction::ignored_files(vec!["plain/**".into(), "!pkg/excluded/**".into()]);
        let explicit = HashInstruction::ignored_files(vec!["pkg/excluded/**".into()]);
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
                negative_subtree.clone(),
                nested_project.clone(),
                negative_file.clone(),
                unrelated.clone(),
                explicit.clone(),
            ],
        ));
        let plans = hash_plans(&plans);
        let index = IgnoredIndex::new(None);
        let batch = DiskBatch::for_plans(workspace, &plans, &|_| false, &index)?.unwrap();
        assert!(
            batch
                .for_group(plans.pool.intern(negative_subtree))
                .is_none()
        );
        assert!(batch.for_group(plans.pool.intern(nested_project)).is_none());
        assert!(batch.for_group(plans.pool.intern(negative_file)).is_some());
        assert!(batch.for_group(plans.pool.intern(unrelated)).is_some());
        assert!(batch.for_group(plans.pool.intern(explicit)).is_some());
        assert_eq!(batch.listing.counts.read_dir_calls, 2);
        assert_eq!(
            batch.paths(&["pkg/excluded/**"], &[], &|_| false)?.files,
            ["pkg/excluded/index.js"]
        );
        Ok(())
    }

    #[test]
    fn shared_ids_match_independent_hash_and_paths_for_learned_and_declared_groups() -> Result<()> {
        use super::super::expand_globs;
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
        let batch = over(DiskListing::walk(
            root,
            ["p"].into_iter().collect(),
            HashSet::new(),
        )?);
        let known = |p: &str| std::fs::read_to_string(root.join(p)).ok();
        {
            for neg in [
                "!p/**/*.ts",
                "!p/**/*.{spec.ts,d.ts}",
                "!p/nested/**",
                "!p/.env",
                "!p/**/*",
            ] {
                for positive in ["p/**/*", "p/**/*.{ts,css}", "p/a.spec.ts", "p/missing.ts"] {
                    let group = [positive.to_string(), neg.to_string()];
                    let old = expand_globs(&group, &[], &source)?;
                    let expected =
                        hash_files(root, &old, known, &reference, RunStage::ATaskMayHaveWritten);
                    let (actual, paths) = batch.hash(&group, &[], &|_| false, known, true)?;
                    assert_eq!((actual, paths), (expected, old.files), "{group:?}");
                }
            }
        }
        Ok(())
    }
}
