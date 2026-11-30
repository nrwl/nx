//! Tracked filesets matched against the file map through the shared glob
//! core (`GlobMatches`): each scope's files in path order, each glob's
//! matches kept for the life of the file map, then each group's union in path
//! order, like the ordinary file-map expansion.
use super::MIN_BATCH_GROUPS;
use super::disk_expansion::{
    CallMatches, EntryMatches, Excluded, GlobEntries, GlobMatches, GlobRules, Negation, RootState,
    SortedPaths, below, exact,
};
use crate::native::glob::build_glob_set;
use crate::native::tasks::recorded_globs::{GLOBSET_LIMIT, RootRead, root_read};
use crate::native::types::FileData;
use anyhow::Result;
use dashmap::DashMap;
use std::collections::HashMap;
use std::sync::{Arc, OnceLock};

/// Each scope's files in path order and the matches of every glob asked of
/// it. They belong to one TaskHasher's immutable file map, so they last as
/// long as it does, growing with the globs asked.
#[derive(Default)]
pub(crate) struct TrackedFileIndices {
    projects: OnceLock<DashMap<String, Arc<KeptScope>>>,
    workspace: Arc<KeptScope>,
    shapes: DashMap<(usize, String), RootRead>,
}

#[cfg(test)]
impl TrackedFileIndices {
    pub(crate) fn indexed_scopes(&self) -> (usize, Option<&[u32]>) {
        (
            self.projects.get().map_or(0, DashMap::len),
            self.workspace.order.get().and_then(Option::as_deref),
        )
    }

    fn kept_patterns(&self) -> usize {
        let projects = self.projects.get().into_iter().flat_map(|scopes| {
            scopes
                .iter()
                .map(|scope| scope.matches.len())
                .collect::<Vec<_>>()
        });
        projects.sum::<usize>() + self.workspace.matches.len()
    }
}

#[derive(Default)]
struct KeptScope {
    order: OnceLock<Option<Vec<u32>>>,
    matches: GlobMatches,
    /// The file map never changes under a scope, so neither does what each
    /// glob's root is.
    decided: CallMatches,
}

fn sorted_positions(files: &[FileData]) -> Option<Vec<u32>> {
    if cfg!(windows) && files.iter().any(|f| f.file.contains('\\')) {
        return None;
    }
    let mut by_path: Vec<_> = (0..u32::try_from(files.len()).ok()?).collect();
    by_path.sort_unstable_by(|&a, &b| files[a as usize].file.cmp(&files[b as usize].file));
    // Regular expansion emits each path once and looks its data up in the file map.
    // Delegate ambiguous snapshots to that same lookup.
    if by_path
        .windows(2)
        .any(|pair| files[pair[0] as usize].file == files[pair[1] as usize].file)
    {
        return None;
    }
    Some(by_path)
}

/// A scope's files in path order.
struct ScopePaths<'a> {
    files: &'a [FileData],
    order: &'a [u32],
}

impl SortedPaths for ScopePaths<'_> {
    fn len(&self) -> usize {
        self.order.len()
    }

    fn path(&self, id: u32) -> &str {
        &self.files[self.order[id as usize] as usize].file
    }
}

struct Pattern<'a> {
    root: &'a str,
    tail: Option<&'a str>,
    regex_cost: usize,
}

impl<'a> Pattern<'a> {
    fn parse(text: &'a str, shapes: &DashMap<(usize, String), RootRead>) -> Option<Self> {
        let (root, tail) = match text.split_once("/**/*") {
            Some((root, tail)) if !tail.is_empty() => (root, Some(tail)),
            None => (text, None),
            _ => return None,
        };
        // Other glob syntax, escapes and non-canonical paths go through Nx's
        // regular fileset compiler and preserve its diagnostics.
        let plain = |c: u8| c.is_ascii_alphanumeric() || b"._- @".contains(&c);
        if root.len() > 4096
            || !root
                .split('/')
                .all(|s| !s.is_empty() && s != "." && s != ".." && s.bytes().all(plain))
        {
            return None;
        }
        let regex_cost = match tail {
            None => 0, // literal + literal directory prefix, neither needs a regex set
            Some(s)
                if s.len() < 512
                    && s.bytes().all(plain)
                    && s.rsplit_once('.').is_some_and(|(_, ext)| !ext.is_empty()) =>
            {
                0
            }
            Some(_) => match root_read(text, shapes) {
                RootRead::No(cost) => cost,
                _ => return None,
            },
        };
        Some(Self {
            root,
            tail,
            regex_cost,
        })
    }
}

/// Regular fileset rules for the shapes Nx's fileset compiler and this
/// matcher read alike: a literal path, or `dir/**/*tail`. Anything else, and
/// a group that could exceed the compiler's regex budget, goes the ordinary
/// way and keeps its diagnostics.
struct FileMapRules<'a> {
    workspace: bool,
    shapes: &'a DashMap<(usize, String), RootRead>,
}

impl FileMapRules<'_> {
    fn pattern<'g>(&self, glob: &'g str) -> Option<Pattern<'g>> {
        let text = glob.strip_prefix('!').unwrap_or(glob);
        let body = match self.workspace {
            true => text.strip_prefix("{workspaceRoot}/")?,
            false => text,
        };
        Pattern::parse(body, self.shapes)
    }
}

/// The files below the pattern's root that it names.
fn ids_under(paths: &impl SortedPaths, pattern: &Pattern) -> Result<Vec<u32>> {
    let under = below(paths, pattern.root).map(|i| i as u32);
    let Some(tail) = pattern.tail else {
        return Ok(under.collect());
    };
    let matcher = build_glob_set(&[format!("**/*{tail}")])?;
    let rest = pattern.root.len() + 1;
    Ok(under
        .filter(|&id| matcher.is_match(&paths.path(id)[rest..]))
        .collect())
}

impl GlobRules for FileMapRules<'_> {
    const COST_LIMIT: usize = GLOBSET_LIMIT;
    const NEEDS_POSITIVE: bool = true;

    fn positive(&self, glob: &str, paths: &impl SortedPaths) -> Result<Option<GlobEntries>> {
        let Some(pattern) = self.pattern(glob) else {
            return Ok(None);
        };
        Ok(Some(GlobEntries {
            entries: vec![EntryMatches {
                root: pattern.root.to_owned(),
                pattern: pattern.tail.is_some(),
                ids: ids_under(paths, &pattern)?,
            }],
            cost: pattern.regex_cost,
        }))
    }

    fn negative(&self, glob: &str, paths: &impl SortedPaths) -> Result<Option<Excluded>> {
        let Some(pattern) = self.pattern(glob) else {
            return Ok(None);
        };
        let mut ids = ids_under(paths, &pattern)?;
        if pattern.tail.is_none()
            && let Some(id) = exact(paths, pattern.root)
        {
            // The root sorts before everything under it.
            ids.insert(0, id as u32);
        }
        Ok(Some(Excluded {
            ids,
            cost: pattern.regex_cost,
        }))
    }

    /// A file map holds every path it names, so no path is outside it.
    fn negations(&self, _glob: &str) -> Result<Vec<Negation>> {
        Ok(Vec::new())
    }
}

/// Both the first suitability check and subsequent matches must accept the
/// whole group, including its combined regex size.
fn visit_group(
    globs: &[String],
    workspace: bool,
    mut visit: impl FnMut(bool, &str) -> Result<Option<usize>>,
) -> Result<bool> {
    let mut saw_positive = false;
    let mut cost = 0usize;
    for raw in globs {
        let (exclude, text) = raw
            .strip_prefix('!')
            .map_or((false, raw.as_str()), |s| (true, s));
        let body = if workspace {
            let Some(body) = text.strip_prefix("{workspaceRoot}/") else {
                return Ok(false);
            };
            body
        } else {
            text
        };
        let Some(regex_cost) = visit(exclude, body)? else {
            return Ok(false);
        };
        cost = cost.saturating_add(regex_cost);
        if cost >= GLOBSET_LIMIT {
            return Ok(false);
        }
        saw_positive |= !exclude;
    }
    Ok(saw_positive)
}

struct Scope<'a> {
    files: &'a [FileData],
    kept: Arc<KeptScope>,
}

pub(crate) struct TrackedBatch<'a> {
    projects: &'a HashMap<String, Vec<FileData>>,
    workspace: &'a [FileData],
    indices: &'a TrackedFileIndices,
}

impl<'a> TrackedBatch<'a> {
    fn new(
        projects: &'a HashMap<String, Vec<FileData>>,
        workspace: &'a [FileData],
        indices: &'a TrackedFileIndices,
    ) -> Self {
        Self {
            projects,
            workspace,
            indices,
        }
    }

    pub(crate) fn for_plans(
        plans: &crate::native::tasks::types::HashPlans,
        projects: &'a HashMap<String, Vec<FileData>>,
        workspace: &'a [FileData],
        indices: &'a TrackedFileIndices,
    ) -> Option<Self> {
        use crate::native::tasks::plan::{Plan, kind};
        if plans.pool.len() < MIN_BATCH_GROUPS {
            return None;
        }
        let groups: Vec<_> = plans
            .plans
            .values()
            .filter(|p| p.has(kind::TRACKED))
            .map(|p| p.only(kind::TRACKED))
            .collect();
        (Plan::union_ids(&groups).len() >= MIN_BATCH_GROUPS)
            .then(|| Self::new(projects, workspace, indices))
    }

    fn scope(&self, project: Option<&str>, globs: &[String]) -> Result<Option<Scope<'a>>> {
        let files = match project {
            Some(p) => match self.projects.get(p) {
                Some(files) => files.as_slice(),
                None => return Ok(None),
            },
            None => self.workspace,
        };
        let projects = self.indices.projects.get_or_init(DashMap::new);
        let kept = match project {
            Some(p) => projects.get(p).map(|kept| Arc::clone(&kept)),
            None => (self.indices.workspace.order.get().is_some())
                .then(|| Arc::clone(&self.indices.workspace)),
        };
        if let Some(kept) = kept {
            return Ok(Some(Scope { files, kept }));
        }
        // A new scope only pays to sort its file map if the whole group can
        // use it. Existing scopes already memoize each pattern and its cost.
        if !visit_group(globs, project.is_none(), |_, text| {
            Ok(Pattern::parse(text, &self.indices.shapes).map(|p| p.regex_cost))
        })? {
            return Ok(None);
        }
        let kept = match project {
            Some(p) => projects.entry(p.to_owned()).or_default().clone(),
            None => Arc::clone(&self.indices.workspace),
        };
        Ok(Some(Scope { files, kept }))
    }

    /// None requests the ordinary matcher, including invalid patterns, mixed
    /// extglobs, negative-only groups and possible combined regex-size errors.
    pub(crate) fn select(
        &self,
        project: Option<&str>,
        globs: &[String],
    ) -> Result<Option<Vec<&'a FileData>>> {
        Ok(self
            .select_indices(project, globs)?
            .map(|(files, ids)| ids.into_iter().map(|i| &files[i as usize]).collect()))
    }

    /// `select` as indices into the scope's file map, in path order.
    pub(crate) fn select_indices(
        &self,
        project: Option<&str>,
        globs: &[String],
    ) -> Result<Option<(&'a [FileData], Vec<u32>)>> {
        let Some(scope) = self.scope(project, globs)? else {
            return Ok(None);
        };
        let Some(order) = scope
            .kept
            .order
            .get_or_init(|| sorted_positions(scope.files))
        else {
            return Ok(None);
        };
        let paths = ScopePaths {
            files: scope.files,
            order,
        };
        let rules = FileMapRules {
            workspace: project.is_none(),
            shapes: &self.indices.shapes,
        };
        let state = |root: &str| {
            Some(match exact(&paths, root) {
                Some(_) => RootState::File,
                None => RootState::Listed,
            })
        };
        let resolved = scope.kept.matches.resolve(
            &paths,
            &rules,
            globs,
            &[],
            &|_| false,
            &state,
            &scope.kept.decided,
        )?;
        Ok(resolved.map(|resolved| {
            (
                scope.files,
                resolved
                    .ids
                    .into_iter()
                    .map(|id| order[id as usize])
                    .collect(),
            )
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::native::tasks::hashers::{
        WorkspaceFileIndex, WorkspaceFileIndicesCache, collect_project_files,
        collect_workspace_file_paths_cached,
    };

    #[test]
    fn unsupported_groups_leave_both_file_indices_unbuilt() -> Result<()> {
        let files = vec![FileData {
            file: "pkg/a.ts".into(),
            hash: "a".into(),
        }];
        let projects = HashMap::from([("p".into(), files.clone())]);
        let indices = TrackedFileIndices::default();
        let batch = TrackedBatch::new(&projects, &files, &indices);
        for group in [
            vec!["pkg/**/*"],
            vec!["pkg/a.ts", "!pkg/**/*"],
            vec!["pkg/a.ts", "pkg/**/*.[", "pkg"],
            vec!["!pkg/a.ts"],
        ] {
            let globs: Vec<_> = group.iter().map(|&g| g.to_owned()).collect();
            assert!(batch.select(Some("p"), &globs)?.is_none(), "{group:?}");
            let globs: Vec<_> = group
                .iter()
                .map(|g| match g.strip_prefix('!') {
                    Some(g) => format!("!{{workspaceRoot}}/{g}"),
                    None => format!("{{workspaceRoot}}/{g}"),
                })
                .collect();
            assert!(batch.select(None, &globs)?.is_none(), "{group:?}");
        }
        assert!(
            batch
                .select(
                    None,
                    &["{workspaceRoot}/pkg".into(), "missing-token".into()]
                )?
                .is_none()
        );
        assert_eq!(indices.indexed_scopes(), (0, None));
        Ok(())
    }

    #[test]
    fn pattern_matches_outlive_the_batch_that_found_them() -> Result<()> {
        let files: Vec<_> = ["p/a.ts", "p/b.ts", "p/c.css"]
            .into_iter()
            .map(|path| FileData {
                file: path.into(),
                hash: path.into(),
            })
            .collect();
        let projects = HashMap::from([("project".to_owned(), files.clone())]);
        let indices = TrackedFileIndices::default();
        let select = |batch: &TrackedBatch, project, group: &[&str]| -> Result<Vec<String>> {
            let globs: Vec<_> = group.iter().map(|g| g.to_string()).collect();
            Ok(batch
                .select(project, &globs)?
                .expect("indexed group")
                .into_iter()
                .map(|f| f.file.clone())
                .collect())
        };
        let group = ["p/**/*.ts", "!p/b.ts"];
        let first = TrackedBatch::new(&projects, &files, &indices);
        assert_eq!(select(&first, Some("project"), &group)?, ["p/a.ts"]);
        assert_eq!(indices.kept_patterns(), 2);

        // The next call's batch finds both patterns matched already.
        let next = TrackedBatch::new(&projects, &files, &indices);
        assert_eq!(select(&next, Some("project"), &group)?, ["p/a.ts"]);
        assert_eq!(indices.kept_patterns(), 2);
        assert_eq!(
            select(&next, Some("project"), &["p/**/*.css"])?,
            ["p/c.css"]
        );
        assert_eq!(
            select(&next, None, &["{workspaceRoot}/p/**/*.ts"])?,
            ["p/a.ts", "p/b.ts"]
        );
        assert_eq!(indices.kept_patterns(), 4);
        Ok(())
    }

    #[test]
    fn matches_many_sparse_groups_with_shared_broad_exclusions() -> Result<()> {
        const GROUPS: u32 = 64;
        const EXCLUDED_FILES: u32 = 4096;
        let files = (0..EXCLUDED_FILES)
            .rev()
            .flat_map(|i| {
                [
                    (i < GROUPS).then(|| format!("pkg/kept/{i}/z.ts")),
                    Some(format!("pkg/generated/{i}/a.ts")),
                    (i < GROUPS).then(|| format!("pkg/kept/{i}/a.ts")),
                ]
                .into_iter()
                .flatten()
            })
            .map(|file| FileData {
                hash: file.clone(),
                file,
            })
            .collect();
        let projects = HashMap::from([("project".to_owned(), files)]);
        let indices = TrackedFileIndices::default();
        let batch = TrackedBatch::new(&projects, &[], &indices);
        for i in 0..GROUPS {
            let group = [
                "!pkg/generated".into(),
                format!("pkg/kept/{i}"),
                format!("pkg/generated/{i}"),
                "!pkg/generated/**/*.ts".into(),
                format!("pkg/kept/{i}/a.ts"),
            ];
            let selected = batch
                .select(Some("project"), &group)?
                .expect("indexed project group");
            assert_eq!(
                selected,
                collect_project_files("project", &group, &projects)?
            );
            let paths: Vec<_> = selected
                .into_iter()
                .map(|file| file.file.as_str())
                .collect();
            assert_eq!(
                paths,
                [format!("pkg/kept/{i}/a.ts"), format!("pkg/kept/{i}/z.ts")]
            );
        }
        let dense = ["pkg", "!pkg/generated", "!pkg/generated/**/*.ts"].map(str::to_owned);
        let selected = batch
            .select(Some("project"), &dense)?
            .expect("indexed dense project group");
        assert_eq!(selected.len(), 2 * GROUPS as usize);
        assert_eq!(
            selected,
            collect_project_files("project", &dense, &projects)?
        );
        Ok(())
    }

    #[test]
    fn delegates_groups_that_can_exceed_the_combined_regex_budget() -> Result<()> {
        let root = "p".repeat(240);
        let group: Vec<_> = (0..1600)
            .map(|i| format!("pkg/{root}{i}/**/*.{{abcdef,ghijkl,mnopqr}}"))
            .collect();
        let projects = HashMap::from([("p".to_owned(), Vec::new())]);
        let indices = TrackedFileIndices::default();
        assert!(collect_project_files("p", &group, &projects)?.is_empty());
        assert!(
            TrackedBatch::new(&projects, &[], &indices)
                .select(Some("p"), &group)?
                .is_none()
        );
        assert_eq!(indices.indexed_scopes(), (0, None));
        // Once a smaller group has indexed the scope, the budget still holds.
        let batch = TrackedBatch::new(&projects, &[], &indices);
        assert!(batch.select(Some("p"), &["pkg/a.ts".to_owned()])?.is_some());
        assert!(batch.select(Some("p"), &group)?.is_none());
        Ok(())
    }

    #[test]
    fn matches_project_and_workspace_files_in_path_order() -> Result<()> {
        let files: Vec<_> = [
            "p/nested/z.ts",
            "p-sibling/a.ts",
            "p/a.d.ts",
            "p/.dot.ts",
            "p/a.css",
            "p/no-extension",
            "p/nested/a.ts",
            "other/a.ts",
            "p/a.ts",
        ]
        .into_iter()
        .map(|path| FileData {
            file: path.into(),
            hash: path.into(),
        })
        .collect();
        let projects = HashMap::from([(
            "project".into(),
            files
                .iter()
                .filter(|f| f.file.starts_with("p/"))
                .cloned()
                .collect(),
        )]);
        let indices = TrackedFileIndices::default();
        let batch = TrackedBatch::new(&projects, &files, &indices);
        let workspace_index = WorkspaceFileIndex::new(Arc::new(files.clone()));
        for group in [
            vec!["p"],
            vec!["p/**/*.{ts,css}", "!p/**/*.d.ts", "!p/nested"],
            vec!["p/**/*.ts", "p/a.d.ts", "!p/nested/z.ts", "p-sibling/a.ts"],
            vec!["p/**/*a.ts", "other", "!p/.dot.ts"],
            vec!["p/no-extension", "p/nested", "p/a.ts", "missing"],
        ] {
            let globs: Vec<_> = group.iter().map(|g| g.to_string()).collect();
            let selected = batch
                .select(Some("project"), &globs)?
                .expect("indexed project group");
            let paths =
                |v: Vec<&FileData>| v.into_iter().map(|f| f.file.clone()).collect::<Vec<_>>();
            assert_eq!(
                paths(selected),
                paths(collect_project_files("project", &globs, &projects)?),
                "{group:?}"
            );
            let workspace: Vec<_> = group
                .iter()
                .map(|g| match g.strip_prefix('!') {
                    Some(g) => format!("!{{workspaceRoot}}/{g}"),
                    None => format!("{{workspaceRoot}}/{g}"),
                })
                .collect();
            assert_eq!(
                paths(
                    batch
                        .select(None, &workspace)?
                        .expect("indexed workspace group")
                ),
                collect_workspace_file_paths_cached(
                    &workspace,
                    &workspace_index,
                    &WorkspaceFileIndicesCache::new(),
                    None,
                )?,
                "{group:?}"
            );
        }
        for group in [
            ["!p/**/*.ts"],
            ["**/*.ts"],
            ["p/**/*.["],
            [r"p/\!literal"],
            ["p/../other"],
        ] {
            assert!(
                batch
                    .select(Some("project"), &group.map(str::to_owned))?
                    .is_none(),
                "{group:?}"
            );
        }
        Ok(())
    }
}
