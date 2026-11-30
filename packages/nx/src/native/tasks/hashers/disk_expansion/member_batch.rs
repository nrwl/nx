//! One hash call's view of the listing the ignored index keeps while its
//! watch runs. Each directory the call's groups read from is classed once,
//! so a group resolves from the listing's kept glob matches the way
//! `expand_globs` over the index's listings would.
use super::super::OnceCache;
use super::entries::Positive;
use super::listing::{MemberListing, subtract};
use super::{FilesExpansion, Negation, ProjectScope, parse_group};
use dashmap::DashMap;
use hashbrown::{HashMap, HashSet};
use rayon::prelude::*;
use std::path::Path;
use std::sync::Arc;

use crate::native::glob::expand_literal_braces;
use crate::native::tasks::types::{HashInstruction, HashPlans};
use crate::native::utils::path::parent_dirs;
use crate::native::walker::{PathPredicate, is_normalized_disk_root};
use crate::native::workspace::ignored_index::IgnoredIndex;

#[derive(Clone, Copy, PartialEq, Debug)]
enum RootState {
    Missing,
    File,
    Listed,
    /// No listing answers for it, so its groups expand the ordinary way.
    Unlisted,
}

pub(crate) struct MemberBatch {
    listing: Arc<MemberListing>,
    roots: HashMap<String, RootState>,
    negations: OnceCache<Vec<Negation>>,
}

impl MemberBatch {
    /// Lists each directory the plans' groups read from that a listing can
    /// answer for, then takes the index's listing.
    pub(crate) fn for_plans(
        workspace_root: &Path,
        plans: &HashPlans,
        index: &IgnoredIndex,
        in_place: &DashMap<String, bool>,
    ) -> Option<Self> {
        use crate::native::tasks::plan::{Plan, kind};
        let disk: Vec<_> = plans
            .plans
            .values()
            .filter(|p| p.has(kind::DISK))
            .map(|p| p.only(kind::DISK))
            .collect();
        let mut seen = HashSet::new();
        let mut roots = HashSet::new();
        for id in Plan::union_ids(&disk) {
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
        Some(Self::over(workspace_root, roots, index, in_place))
    }

    fn over(
        workspace_root: &Path,
        roots: HashSet<String>,
        index: &IgnoredIndex,
        in_place: &DashMap<String, bool>,
    ) -> Self {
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
        Self {
            listing: index.member_listing(),
            roots,
            negations: OnceCache::new(),
        }
    }

    /// The files a group matches, as `expand_globs` finds them through the
    /// index's listings. `None` sends the group the ordinary way: it reads a
    /// directory no listing answers for, or one of its globs does not parse.
    pub(crate) fn expand(
        &self,
        globs: &[impl AsRef<str>],
        project_roots: &[String],
        tracked_file: PathPredicate,
    ) -> Option<FilesExpansion> {
        let mut positives = Vec::new();
        let mut negatives = Vec::new();
        let mut negation_globs = Vec::new();
        for glob in globs.iter().map(AsRef::as_ref) {
            if glob.starts_with('!') {
                let excluded = self.listing.negatives(glob).ok()?;
                if !excluded.is_empty() {
                    negatives.push(excluded);
                }
                negation_globs.push(glob);
            } else {
                positives.push(self.listing.positives(glob).ok()?);
            }
        }
        let scope = std::cell::OnceCell::new();
        let mut ids = Vec::new();
        let mut literals = Vec::new();
        for entry in positives.iter().flat_map(|entries| entries.iter()) {
            if !entry.pattern && tracked_file(&entry.root) {
                literals.push(entry.root.as_str());
                continue;
            }
            match self.roots.get(&entry.root)? {
                RootState::Missing => {}
                RootState::File if !entry.pattern => literals.push(entry.root.as_str()),
                RootState::File => {}
                RootState::Listed => {
                    let scope = scope.get_or_init(|| ProjectScope::new(project_roots));
                    if scope.nested_roots(&entry.root).next().is_some() {
                        ids.extend(entry.ids.iter().copied().filter(|&id| {
                            !scope.crosses_nested_root(&entry.root, self.listing.path(id))
                        }));
                    } else {
                        ids.extend_from_slice(&entry.ids);
                    }
                }
                RootState::Unlisted => return None,
            }
        }
        ids.sort_unstable();
        ids.dedup();
        subtract(&mut ids, &negatives);
        let mut files: Vec<String> = ids
            .into_iter()
            .map(|id| self.listing.path(id).to_owned())
            .collect();
        if !literals.is_empty() {
            let negations = negation_globs
                .into_iter()
                .map(|glob| {
                    self.negations
                        .get_or_try_init(glob.to_owned(), || Ok(parse_group(&[glob])?.1))
                })
                .collect::<anyhow::Result<Vec<_>>>()
                .ok()?;
            let excluded = |path: &str| {
                negations
                    .iter()
                    .flat_map(|n| n.iter())
                    .any(|n| n.excludes(path))
            };
            files.extend(
                literals
                    .into_iter()
                    .filter(|path| !excluded(path))
                    .map(str::to_owned),
            );
            files.sort_unstable();
            files.dedup();
        }
        Some(FilesExpansion { files })
    }
}

#[cfg(test)]
mod tests {
    use super::super::{Source, expand_globs};
    use super::*;
    use crate::native::workspace::ignored_index::Watch;
    use anyhow::Result;
    use assert_fs::TempDir;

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

    /// `for_plans` for bare groups: tracks each root, as `register_prefixes`
    /// does, and classes it.
    fn batch(root: &Path, index: &IgnoredIndex, groups: &[&[&str]]) -> MemberBatch {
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
        MemberBatch::over(root, roots, index, &DashMap::new())
    }

    #[test]
    fn groups_resolve_as_the_ordinary_expansion_over_the_same_listings() -> Result<()> {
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
        let members = batch(root, &index, &groups);
        let source = Source::fileset(root, &tracked_file, |dir, accept, skip| {
            index.files_under_in(root, dir, is_normalized_disk_root(dir), accept, skip, None)
        });
        for (group, scope) in cases {
            let expected = expand_globs(group, scope, &source)?.files;
            let actual = members.expand(group, scope, &tracked_file);
            assert_eq!(
                actual.map(|e| e.files),
                Some(expected),
                "{group:?} {scope:?}"
            );
        }
        Ok(())
    }

    #[test]
    fn a_root_no_listing_answers_for_sends_its_group_the_ordinary_way() -> Result<()> {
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
        let members = batch(root, &index, &groups);
        assert!(members.expand(groups[0], &[], &|_| false).is_some());
        for group in &groups[1..] {
            assert!(
                members.expand(group, &[], &|_| false).is_none(),
                "{group:?}"
            );
        }
        // A malformed glob is the ordinary expansion's to report.
        assert!(members.expand(&["pkg/[z-a]"], &[], &|_| false).is_none());
        Ok(())
    }

    #[test]
    fn the_listing_and_its_matches_last_until_a_file_joins_or_leaves() -> Result<()> {
        let temp = workspace()?;
        let root = temp.path();
        let index = watched();
        let group: &[&str] = &["pkg/**/*.js", "!pkg/nested/**"];
        let files = |members: &MemberBatch| members.expand(group, &[], &|_| false).unwrap().files;

        let first = batch(root, &index, &[group]);
        assert_eq!(files(&first), ["pkg/a.js"]);
        let cached = first.listing.cached_globs();

        // A rewrite keeps the membership, so the next call keeps the listing.
        std::fs::write(root.join("pkg/a.js"), "rewritten")?;
        index.note_written(root, "pkg/a.js");
        let second = batch(root, &index, &[group]);
        assert!(Arc::ptr_eq(&first.listing, &second.listing));
        assert_eq!(files(&second), ["pkg/a.js"]);
        assert_eq!(second.listing.cached_globs(), cached);

        std::fs::write(root.join("pkg/new.js"), "new")?;
        index.note_written(root, "pkg/new.js");
        let third = batch(root, &index, &[group]);
        assert!(!Arc::ptr_eq(&second.listing, &third.listing));
        assert_eq!(files(&third), ["pkg/a.js", "pkg/new.js"]);

        std::fs::remove_file(root.join("pkg/a.js"))?;
        index.note_deleted_all(&["pkg/a.js"]);
        let fourth = batch(root, &index, &[group]);
        assert!(!Arc::ptr_eq(&third.listing, &fourth.listing));
        assert_eq!(files(&fourth), ["pkg/new.js"]);
        Ok(())
    }
}
