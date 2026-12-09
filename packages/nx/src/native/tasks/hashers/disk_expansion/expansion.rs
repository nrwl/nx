//! Turning parsed entries into the files they name: what an expansion may
//! lean on instead of the disk, the loop that resolves each entry, and the
//! disk step it falls back to. The traversal itself is `create_walker`'s; what is here is the
//! per-entry decision and the stamp it reads.

use std::path::Path;
use std::sync::Arc;

use anyhow::{Result, bail};
use dashmap::DashMap;

use super::entries::{Below, Negation, Positive};
use super::file_map::PathIndex;
use super::scope::ProjectScope;
use crate::native::glob::{expand_literal_braces, normalize_glob};
use crate::native::types::FileData;
use crate::native::walker::{PathPredicate, read_directory};

/// Expansion per `files:{project}:[...]` instruction, scoped to one `hash_plans`
/// call: a group is listed or walked afresh for the next one.
pub(crate) type FilesExpansionCache = DashMap<String, Arc<FilesExpansion>>;

/// Lists a directory, asked of whoever knows: the ignored index answers from
/// a listing it keeps or from the disk, a caller without one reads the disk,
/// and a regular fileset lists the file map. `accept` is passed in so the
/// answer is filtered as it is gathered, and a walk need not enter the
/// directories in the last argument. `None` when the directory cannot be
/// read at all.
pub(crate) type ListDirectory<'a> =
    Box<dyn Fn(&str, PathPredicate, &[String]) -> Option<Vec<String>> + Sync + 'a>;

/// Reads the disk every time, for a caller with no index behind it.
fn disk_files(workspace_root: &Path) -> ListDirectory<'_> {
    Box::new(move |dir, accept, skip| read_directory(workspace_root, dir, accept, skip))
}

/// For a caller with no workspace context: every path is checked on disk.
pub(crate) const NOTHING_TRACKED: PathPredicate<'static> = &|_| false;

/// What an expansion may lean on instead of the disk, and whether it reads
/// the disk at all. On disk a path is read wherever it points: a `dist`
/// linked into a build cache holds the files a task wrote.
pub(crate) struct Source<'a> {
    /// Whether the file map already holds this exact path as a file, so it
    /// needs no stat. A directory never answers yes: the file map holds only
    /// files.
    tracked_file: Box<dyn Fn(&str) -> bool + Sync + 'a>,
    /// How a directory is listed, see `ListDirectory`.
    list_directory: ListDirectory<'a>,
    /// The workspace a path the source does not track is stat'ed in. `None`
    /// when the source is the whole answer and the disk is never read.
    disk: Option<&'a Path>,
    /// Directories a walk does not enter on top of the hardcoded ones: the
    /// configured Nx cache and workspace-data locations, see `skipping`.
    skipped: &'a [String],
}

impl<'a> Source<'a> {
    /// An `includeIgnored` fileset. It is hashed alongside tracked files, so
    /// the context can vouch for a path.
    pub(crate) fn fileset(
        workspace_root: &'a Path,
        tracked_file: PathPredicate<'a>,
        list_directory: impl Fn(&str, PathPredicate, &[String]) -> Option<Vec<String>> + Sync + 'a,
    ) -> Self {
        Self {
            tracked_file: Box::new(tracked_file),
            list_directory: Box::new(list_directory),
            disk: Some(workspace_root),
            skipped: &[],
        }
    }

    /// A fileset read straight from disk, with no index to ask.
    pub(crate) fn fileset_reading_disk(
        tracked_file: PathPredicate<'a>,
        workspace_root: &'a Path,
    ) -> Self {
        Self {
            tracked_file: Box::new(tracked_file),
            list_directory: disk_files(workspace_root),
            disk: Some(workspace_root),
            skipped: &[],
        }
    }

    /// Never walks into `skipped`, workspace-relative as `skippable_dirs`
    /// gives them. A glob rooted inside one still reads it.
    pub(crate) fn skipping(self, skipped: &'a [String]) -> Self {
        Self { skipped, ..self }
    }

    /// The same, for a caller with no workspace context either.
    pub(crate) fn fileset_from_disk(workspace_root: &'a Path) -> Self {
        Self::fileset_reading_disk(NOTHING_TRACKED, workspace_root)
    }

    /// A dependency's declared outputs. They were written by a task that has
    /// run, so the file map predates them and nothing is taken on trust.
    pub(crate) fn declared_outputs(workspace_root: &'a Path) -> Self {
        Self::fileset_from_disk(workspace_root)
    }

    /// A regular fileset: `files` are all there is, and the disk is never
    /// read. A path that is not a file in them is a directory or nothing.
    pub(crate) fn file_map(files: &'a [FileData], index: &'a PathIndex) -> Self {
        Self {
            tracked_file: Box::new(move |path| index.find(files, path).is_some()),
            list_directory: Box::new(move |dir, accept, _skip| {
                Some(
                    index
                        .under(files, dir)
                        .map(|i| &files[i as usize].file)
                        .filter(|path| accept(path))
                        .cloned()
                        .collect(),
                )
            }),
            disk: None,
            skipped: &[],
        }
    }
}

pub struct FilesExpansion {
    /// Existing files matched by the group, sorted, workspace-relative.
    pub files: Vec<String>,
}

/// Expands a group of globs into the files it names. `source` says what the
/// expansion may lean on instead of the disk, see `expand_entries`. Every
/// positive glob is resolved from its literal prefix, then the negations
/// filter the result. `project_roots` are the group's, see `scope_roots`.
pub(crate) fn expand_globs(
    globs: &[impl AsRef<str>],
    project_roots: &[String],
    source: &Source,
) -> Result<FilesExpansion> {
    let (positives, negations) = parse_group(globs)?;
    let scope = ProjectScope::new(project_roots);
    expand_entries(&positives, &negations, &scope, source)
}

/// A group's entries split at their literal prefixes, positives then
/// negations. Each brace group becomes one entry per alternative first, so
/// what a parser sees never holds a `{a,b}`.
pub(crate) fn parse_group(globs: &[impl AsRef<str>]) -> Result<(Vec<Positive>, Vec<Negation>)> {
    let mut positives = Vec::new();
    let mut negations = Vec::new();
    for glob in globs {
        let glob = glob.as_ref();
        reject_unresolved_token(glob)?;
        // Decided before the braces expand, so an alternative that begins
        // with `!` cannot turn a positive entry into an exclusion.
        let negated = glob.starts_with('!');
        for entry in expand_literal_braces(glob) {
            match negated {
                true => negations.push(Negation::parse(&entry)?),
                false => positives.push(Positive::parse(&entry)?),
            }
        }
    }
    Ok((positives, negations))
}

/// Resolves already-split entries into the files they name. `source` says
/// what may be leaned on: `tracked_file` skips the stat on an exact path,
/// and `list_directory` may answer from a listing instead of walking. Walks
/// skip the same directories the workspace walker never enters, but an
/// exact path or a prefix inside one of them is read as-is. A walk keeps
/// only the files `scope` admits.
pub(crate) fn expand_entries(
    positives: &[Positive],
    negations: &[Negation],
    scope: &ProjectScope,
    source: &Source,
) -> Result<FilesExpansion> {
    let Source {
        tracked_file,
        list_directory,
        disk,
        skipped,
    } = source;

    // One question asked at every place a path joins `found`, so no entry
    // reaches the result without it.
    let excluded = |path: &str| negations.iter().any(|n| n.excludes(path));

    let mut found: Vec<String> = Vec::new();
    for entry in positives {
        let root = &entry.root;
        let has_pattern = entry.below.is_pattern();
        if !has_pattern && tracked_file(root) {
            if !excluded(root) {
                found.push(root.clone());
            }
            continue;
        }
        if let Some(workspace_root) = disk {
            let Ok(metadata) = std::fs::metadata(workspace_root.join(root)) else {
                continue;
            };
            if metadata.is_file() {
                if !has_pattern && !excluded(root) {
                    found.push(root.clone());
                }
                continue;
            }
        }
        // An exact entry names no directory's contents.
        if matches!(entry.below, Below::Exact) {
            continue;
        }
        // A directory named by its exact path means everything under it;
        // with a pattern, only the remainder after the prefix is matched.
        // Excluded files are dropped before they are stat'ed.
        let accept =
            |path: &str| entry.matches(path) && !excluded(path) && scope.admits(entry, path);
        let mut skip = scope.nested_below(entry);
        skip.extend(
            negations
                .iter()
                .filter_map(Negation::whole_directory)
                .filter(|dir| root.is_empty() || dir.starts_with(&format!("{root}/")))
                .map(str::to_string),
        );
        skip.extend(skipped.iter().cloned());
        if let Some(under) = list_directory(root, &accept, &skip) {
            // Filtered again: a source is asked to apply `accept` so it can
            // skip work, not trusted to have done it.
            found.extend(under.into_iter().filter(|path| accept(path)));
        }
    }

    // Sorted and deduped rather than gathered into a set: one pass at the end
    // beats a tree insert per path, and two entries may name the same file.
    found.sort_unstable();
    found.dedup();
    Ok(FilesExpansion { files: found })
}

pub(crate) fn expand_cached(
    key: &str,
    cache: &FilesExpansionCache,
    expand: impl FnOnce() -> Result<FilesExpansion>,
) -> Result<Arc<FilesExpansion>> {
    if let Some(cached) = cache.get(key) {
        return Ok(Arc::clone(&cached));
    }
    let expansion = Arc::new(expand()?);
    cache.insert(key.to_string(), Arc::clone(&expansion));
    Ok(expansion)
}

/// What a fileset glob may not say: an absolute path, any `..` segment even
/// one that stays inside (`dist/a/../b`), or any `.` segment. `partition_glob`
/// answers only where literal text stops; these rules are the fileset's.
fn validate_shape(glob: &str) -> Result<()> {
    if Path::new(glob).is_absolute() || glob.starts_with('/') {
        bail!("The fileset \"{glob}\" is an absolute path; globs are workspace-relative.");
    }
    for segment in glob.split('/') {
        if segment == ".." {
            bail!(
                "The fileset \"{glob}\" has a `..` segment; write it relative to the workspace root without `..`."
            );
        }
        if segment == "." {
            bail!(
                "The fileset \"{glob}\" has a `.` segment; write it relative to the workspace root without `./`."
            );
        }
    }
    Ok(())
}

/// A token left in a resolved glob would be walked as a literal: a bare
/// `{workspaceRoot}` reads a file of that name, and one left mid-glob
/// (`{workspaceRoot}**/*.js`, `!{workspaceRoot}**/.env*`) walks or excludes
/// the wrong path. Refused where entries are parsed, since every expansion
/// path, `expandFilesInput` included, reaches it.
fn reject_unresolved_token(glob: &str) -> Result<()> {
    let body = glob.strip_prefix('!').unwrap_or(glob);
    if body.contains("{workspaceRoot}") || body.contains("{projectRoot}") {
        // Resolution leaves `{projectRoot}` behind only on a root project.
        let root_project = if body.contains("{projectRoot}") {
            " On a root project `{projectRoot}` is the workspace root, so name a directory under it instead, such as `{projectRoot}/dist/**`."
        } else {
            ""
        };
        bail!(
            "The includeIgnored fileset \"{glob}\" still holds a root token after resolution: a bare root token is not allowed, `{{workspaceRoot}}` must start the glob (after any `!`) followed by `/`, and `{{projectRoot}}` must be a whole segment.{root_project}"
        );
    }
    Ok(())
}

/// Rejects a glob that says it reads outside the workspace, or a negation
/// that excludes nothing, before anything reads the disk. A glob with no
/// leading directory (`**/*`, `*.gen`) is allowed: it reads from the
/// workspace root, which is slow but not wrong.
pub(crate) fn validate_files_glob(glob: &str) -> Result<()> {
    if let Some(body) = glob.strip_prefix('!') {
        let body = normalize_glob(body);
        if body.is_empty() {
            bail!("The fileset \"{glob}\" names nothing to exclude.");
        }
        for expanded in expand_literal_braces(&body) {
            validate_shape(&expanded)?;
        }
        return Ok(());
    }
    for expanded in expand_literal_braces(&normalize_glob(glob)) {
        validate_shape(&expanded)?;
    }
    Ok(())
}

/// `validate_files_glob` for every entry of a project's group, plus the one
/// rule that needs the whole group: it must not only exclude.
pub(crate) fn validate_files_globs(project: &str, globs: &[String]) -> Result<()> {
    if !globs.is_empty() && globs.iter().all(|glob| glob.starts_with('!')) {
        bail!(
            "The includeIgnored fileset \"{}\" applied to \"{project}\" is a negation with no positive includeIgnored fileset to filter. A negation only filters the positive includeIgnored filesets resolved with it: the project's own, or the `dependencies: true` group it is propagated to each dependency with.",
            globs[0]
        );
    }
    globs.iter().try_for_each(|glob| validate_files_glob(glob))
}
