//! A sorted list of paths with each glob's matches kept beside it, and the
//! one way a group of globs resolves against it. Disk listings and the file
//! map's tracked scopes both use it, each with its own glob rules.
use super::super::OnceCache;
use super::{Negation, ProjectScope};
use anyhow::Result;
use std::ops::Range;
use std::sync::Arc;

use crate::native::walker::PathPredicate;

/// Paths sorted by workspace-relative path, by id.
pub(crate) trait SortedPaths {
    fn len(&self) -> usize;
    fn path(&self, id: u32) -> &str;
    /// The length of the widest root a walk could see this path from.
    fn visible_from(&self, _id: u32) -> usize {
        0
    }
}

fn partition_point(paths: &impl SortedPaths, start: usize, below: impl Fn(&str) -> bool) -> usize {
    let (mut low, mut high) = (start, paths.len());
    while low < high {
        let middle = low + (high - low) / 2;
        if below(paths.path(middle as u32)) {
            low = middle + 1;
        } else {
            high = middle;
        }
    }
    low
}

// A sibling such as "pkg-tests" sorts between "pkg" and "pkg/".
pub(crate) fn below(paths: &impl SortedPaths, root: &str) -> Range<usize> {
    if root.is_empty() {
        return 0..paths.len();
    }
    let prefix = format!("{root}/");
    let start = partition_point(paths, 0, |path| path < prefix.as_str());
    start..partition_point(paths, start, |path| path.starts_with(&prefix))
}

pub(crate) fn exact(paths: &impl SortedPaths, path: &str) -> Option<usize> {
    let at = partition_point(paths, 0, |p| p < path);
    (at < paths.len() && paths.path(at as u32) == path).then_some(at)
}

/// One positive entry of a glob: the directory it reads from, and the listed
/// files below it that the entry names.
pub(crate) struct EntryMatches {
    pub(crate) root: String,
    pub(crate) pattern: bool,
    pub(crate) ids: Vec<u32>,
}

/// A positive glob's entries, and what compiling it costs toward the rules'
/// limit.
pub(crate) struct GlobEntries {
    pub(crate) entries: Vec<EntryMatches>,
    pub(crate) cost: usize,
}

/// The ids a `!` glob excludes, sorted, and its cost.
pub(crate) struct Excluded {
    pub(crate) ids: Vec<u32>,
    pub(crate) cost: usize,
}

/// How one kind of list reads globs. `None` from either method sends the
/// whole group the ordinary way.
pub(crate) trait GlobRules {
    /// A group whose costs reach this goes the ordinary way.
    const COST_LIMIT: usize = usize::MAX;
    /// Whether a group needs a positive glob to be answered.
    const NEEDS_POSITIVE: bool = false;
    fn positive(&self, glob: &str, paths: &impl SortedPaths) -> Result<Option<GlobEntries>>;
    fn negative(&self, glob: &str, paths: &impl SortedPaths) -> Result<Option<Excluded>>;
    /// The exclusions an exact path outside the list is checked against.
    fn negations(&self, glob: &str) -> Result<Vec<Negation>>;
}

/// What an entry's root is, as far as one call can tell.
#[derive(Clone, Copy, PartialEq, Debug)]
pub(crate) enum RootState {
    Missing,
    File,
    Listed,
    /// No list answers for it, so the group expands the ordinary way.
    Unlisted,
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
    glob: Arc<Option<GlobEntries>>,
    picks: Vec<Pick>,
}

impl CallGlob {
    fn entries(&self) -> &GlobEntries {
        (*self.glob)
            .as_ref()
            .expect("decided only for globs the rules answer")
    }
}

/// Each glob's entries decided against one set of root states, and the
/// parsed exclusions an unlisted path is checked against. It lives as long
/// as those states hold.
#[derive(Default)]
pub(crate) struct CallMatches {
    globs: OnceCache<Option<CallGlob>>,
    negations: OnceCache<Vec<Negation>>,
}

/// A group's files: listed ones by id, in path order, and exact paths the
/// list does not hold.
#[derive(Default)]
pub(crate) struct Resolved {
    pub(crate) ids: Vec<u32>,
    pub(crate) unlisted: Vec<String>,
}

/// Each glob's matches over one list, kept as long as the list.
#[derive(Default)]
pub(crate) struct GlobMatches {
    positives: OnceCache<Option<GlobEntries>>,
    negatives: OnceCache<Option<Excluded>>,
}

/// Drops every negative id from `positives`, which are sorted and unique.
fn subtract(positives: &mut Vec<u32>, negatives: &[&Excluded]) {
    let probes = negatives.iter().map(|g| g.ids.len()).sum::<usize>();
    // Tiny positives can probe broad negative sets directly. Otherwise
    // subtract sorted IDs in one pass, preserving canonical path order.
    if probes > positives.len().saturating_mul(32) {
        positives.retain(|id| negatives.iter().all(|g| g.ids.binary_search(id).is_err()));
    } else if probes != 0 {
        let mut excluded: Vec<_> = negatives
            .iter()
            .flat_map(|g| g.ids.iter().copied())
            .collect();
        excluded.sort_unstable();
        excluded.dedup();
        let mut excluded = excluded.into_iter().peekable();
        positives.retain(|id| {
            while excluded.next_if(|n| n < id).is_some() {}
            excluded.next_if_eq(id).is_none()
        });
    }
}

impl GlobMatches {
    /// Decides each entry of `glob` against `tracked` and `state`.
    fn decide(
        &self,
        paths: &impl SortedPaths,
        rules: &impl GlobRules,
        glob: &str,
        tracked: PathPredicate,
        state: &dyn Fn(&str) -> Option<RootState>,
    ) -> Result<Option<CallGlob>> {
        let entries = self
            .positives
            .get_or_try_init(glob.to_string(), || rules.positive(glob, paths))?;
        let Some(found) = entries.as_ref() else {
            return Ok(None);
        };
        let literal = |root: &str| Pick::Literal(exact(paths, root).map(|id| id as u32));
        let mut picks = Vec::with_capacity(found.entries.len());
        for entry in &found.entries {
            let pick = if !entry.pattern && tracked(&entry.root) {
                literal(&entry.root)
            } else {
                match state(&entry.root) {
                    Some(RootState::File) if !entry.pattern => literal(&entry.root),
                    Some(RootState::File | RootState::Missing) => Pick::Skip,
                    Some(RootState::Listed) => Pick::Directory,
                    Some(RootState::Unlisted) | None => return Ok(None),
                }
            };
            picks.push(pick);
        }
        Ok(Some(CallGlob {
            glob: entries,
            picks,
        }))
    }

    /// The files a group matches. `tracked` and `state` say what each
    /// entry's root is, and `call` keeps those answers for as long as they
    /// hold. `None` sends the group the ordinary way.
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn resolve<R: GlobRules>(
        &self,
        paths: &impl SortedPaths,
        rules: &R,
        globs: &[impl AsRef<str>],
        project_roots: &[String],
        tracked: PathPredicate,
        state: &dyn Fn(&str) -> Option<RootState>,
        call: &CallMatches,
    ) -> Result<Option<Resolved>> {
        let mut positives = Vec::new();
        let mut negatives = Vec::new();
        let mut negation_globs = Vec::new();
        let mut cost = 0usize;
        for glob in globs.iter().map(AsRef::as_ref) {
            if glob.starts_with('!') {
                let excluded = self
                    .negatives
                    .get_or_try_init(glob.to_string(), || rules.negative(glob, paths))?;
                let Some(found) = excluded.as_ref() else {
                    return Ok(None);
                };
                cost = cost.saturating_add(found.cost);
                negatives.push(excluded);
                negation_globs.push(glob);
            } else {
                let decided = call.globs.get_or_try_init(glob.to_string(), || {
                    self.decide(paths, rules, glob, tracked, state)
                })?;
                let Some(found) = decided.as_ref() else {
                    return Ok(None);
                };
                cost = cost.saturating_add(found.entries().cost);
                positives.push(decided);
            }
            if cost >= R::COST_LIMIT {
                return Ok(None);
            }
        }
        if R::NEEDS_POSITIVE && positives.is_empty() {
            return Ok(None);
        }
        let scope = std::cell::OnceCell::new();
        let mut resolved = Resolved::default();
        for decided in positives.iter().filter_map(|d| Option::as_ref(d)) {
            for (entry, pick) in decided.entries().entries.iter().zip(&decided.picks) {
                match *pick {
                    Pick::Skip => {}
                    Pick::Literal(Some(id)) => resolved.ids.push(id),
                    Pick::Literal(None) => resolved.unlisted.push(entry.root.clone()),
                    Pick::Directory => {
                        let scope = scope.get_or_init(|| ProjectScope::new(project_roots));
                        if scope.nested_roots(&entry.root).next().is_some() {
                            resolved.ids.extend(entry.ids.iter().copied().filter(|&id| {
                                !scope.crosses_nested_root(&entry.root, paths.path(id))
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
        let excluded: Vec<&Excluded> = negatives
            .iter()
            .filter_map(|n| Option::as_ref(n))
            .filter(|n| !n.ids.is_empty())
            .collect();
        subtract(&mut resolved.ids, &excluded);
        if !resolved.unlisted.is_empty() {
            let negations = negation_globs
                .into_iter()
                .map(|glob| {
                    call.negations
                        .get_or_try_init(glob.to_owned(), || rules.negations(glob))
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

    #[cfg(test)]
    pub(crate) fn len(&self) -> usize {
        self.positives.len() + self.negatives.len()
    }
}

/// Every resolved path in order, with its id when listed.
pub(crate) fn ordered<'a>(
    paths: &'a impl SortedPaths,
    resolved: &'a Resolved,
) -> Vec<(&'a str, Option<u32>)> {
    let mut ordered: Vec<_> = resolved
        .ids
        .iter()
        .map(|&id| (paths.path(id), Some(id)))
        .collect();
    if !resolved.unlisted.is_empty() {
        ordered.extend(resolved.unlisted.iter().map(|path| (path.as_str(), None)));
        ordered.sort_unstable_by(|a, b| a.0.cmp(b.0));
        ordered.dedup_by(|a, b| a.0 == b.0);
    }
    ordered
}
