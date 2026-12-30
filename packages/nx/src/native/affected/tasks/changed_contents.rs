//! What changed inside the files the hasher reads by content rather than by
//! bytes: field-filtered JSON inputs and the root tsconfig. Without it such a
//! file counts as changed whenever it is in the diff. Each is read at both
//! revisions only when some instruction asks about it.

use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::convert::Infallible;
use std::path::Path;
use std::process::Stdio;
use std::sync::{Arc, OnceLock};

use crate::native::project_graph::hashing::HashingProjectGraph;
use crate::native::project_graph::utils::{create_project_root_mappings, find_project_for_path};
use crate::native::tasks::hashing::hashers::{OnceCache, file_kind};
use crate::native::tasks::types::JsonFileSetInput;
use crate::native::utils::command::create_command;
use crate::native::utils::json_diff::{MODIFIED, Ordered, json_changes, parse_ordered};
use crate::native::utils::path::normalize_js_path;
use crate::native::workspace::types::ProjectFiles;

const ROOT_TSCONFIG_FILES: [&str; 2] = ["tsconfig.base.json", "tsconfig.json"];

/// How git saw a changed file between the two ends of the diff.
#[napi(string_enum = "lowercase")]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ChangedFileStatus {
    Added,
    Modified,
    Deleted,
}

/// Where a changed file's two versions are read: `base` from git, `head` from
/// git or, unset, the working tree.
#[napi(object)]
pub struct FileRevisions {
    pub base: String,
    pub head: Option<String>,
}

pub(crate) struct ChangedContents<'a> {
    graph: Option<&'a HashingProjectGraph>,
    files: Revisions<'a>,
    changed_files: &'a [String],
    /// `selectivelyHashTsConfig`: a task hashes its own project's paths
    /// entries. Otherwise it hashes none.
    selective: bool,
    json: OnceCache<Option<Vec<Vec<String>>>>,
    ts_config: OnceLock<TsConfigTouch>,
    /// Each project's files in Nx's file map, the lists the folder-state
    /// hash reads. Unset when the caller has none, and then any change
    /// counts as moving its folder's state.
    project_files: Option<&'a ProjectFiles>,
    /// Per project, per folder, the names of the files directly in it, by kind.
    folders: OnceCache<HashMap<String, HashMap<String, HashSet<String>>>>,
    changed: OnceLock<HashSet<String>>,
    /// Whether each changed file was added, edited or deleted, when the diff
    /// says. Unset for `--files` and `--stdin`, which name files only.
    statuses: Option<&'a HashMap<String, ChangedFileStatus>>,
}

/// Which `TsConfiguration` instructions a root tsconfig change reaches.
enum TsConfigTouch {
    All,
    Projects(HashSet<String>),
}

struct Revisions<'a> {
    workspace_root: &'a Path,
    revisions: Option<&'a FileRevisions>,
}

impl Default for ChangedContents<'_> {
    fn default() -> Self {
        Self {
            graph: None,
            files: Revisions {
                workspace_root: Path::new(""),
                revisions: None,
            },
            changed_files: &[],
            selective: false,
            json: OnceCache::new(),
            ts_config: OnceLock::new(),
            project_files: None,
            folders: OnceCache::new(),
            changed: OnceLock::new(),
            statuses: None,
        }
    }
}

impl<'a> ChangedContents<'a> {
    pub(crate) fn new(
        graph: &'a HashingProjectGraph,
        workspace_root: &'a str,
        revisions: Option<&'a FileRevisions>,
        changed_files: &'a [String],
        project_files: Option<&'a ProjectFiles>,
        selective: bool,
    ) -> Self {
        Self {
            graph: Some(graph),
            files: Revisions {
                workspace_root: Path::new(workspace_root),
                revisions,
            },
            changed_files,
            selective,
            json: OnceCache::new(),
            ts_config: OnceLock::new(),
            project_files,
            folders: OnceCache::new(),
            changed: OnceLock::new(),
            statuses: None,
        }
    }

    /// The diff's status for each changed file, keyed by its path as listed.
    pub(crate) fn with_statuses(
        mut self,
        statuses: Option<&'a HashMap<String, ChangedFileStatus>>,
    ) -> Self {
        self.statuses = statuses;
        self
    }

    /// Whether the change to `file` can move its folder's state, the kinds of
    /// files the folder holds. An edit never does. An added file does when
    /// every file of its kind in the folder was added: the kind is new. A
    /// deleted one when no file of its kind is left. Without a status, a file
    /// still there counts when every file of its kind changed, so an edit to
    /// the only file of its kind counts too. Folders are read from `owner`'s
    /// files in the file map, as the hash reads them, never from disk.
    pub(crate) fn moves_folder_state(&self, owner: &str, file: &str) -> bool {
        let Some(project_files) = self.project_files else {
            return true;
        };
        let Ok(folders) = self.folders.get_or_try_init(owner.to_string(), || {
            let mut folders: HashMap<String, HashMap<String, HashSet<String>>> = HashMap::new();
            for data in project_files.get(owner).into_iter().flatten() {
                let (folder, name) = data.file.rsplit_once('/').unwrap_or(("", &data.file));
                folders
                    .entry(folder.to_string())
                    .or_default()
                    .entry(file_kind(name).to_string())
                    .or_default()
                    .insert(name.to_string());
            }
            Ok::<_, Infallible>(folders)
        });
        let (folder, name) = file.rsplit_once('/').unwrap_or(("", file));
        let status = self
            .statuses
            .and_then(|statuses| statuses.get(file))
            .copied();
        if status == Some(ChangedFileStatus::Modified) {
            return false;
        }
        let Some(names) = folders
            .get(folder)
            .and_then(|kinds| kinds.get(file_kind(name)))
        else {
            return true;
        };
        let path = |other: &String| {
            if folder.is_empty() {
                other.clone()
            } else {
                format!("{folder}/{other}")
            }
        };
        let status_of = |other: &String| {
            self.statuses
                .and_then(|statuses| statuses.get(&path(other)))
                .copied()
        };
        match status {
            // The file map may still list deleted files: only what is left counts.
            Some(ChangedFileStatus::Deleted) => {
                return names
                    .iter()
                    .all(|other| status_of(other) == Some(ChangedFileStatus::Deleted));
            }
            Some(ChangedFileStatus::Added) => {
                return names.contains(name)
                    && names
                        .iter()
                        .all(|other| status_of(other) == Some(ChangedFileStatus::Added));
            }
            _ => {}
        }
        if !names.contains(name) {
            return false;
        }
        let changed = self.changed.get_or_init(|| {
            self.changed_files
                .iter()
                .map(|file| normalize_js_path(file))
                .collect()
        });
        names.iter().all(|other| changed.contains(&path(other)))
    }

    /// Whether `file`, read through `json`'s field filters, can hash differently.
    pub(crate) fn json_file_changed(&self, file: &str, json: &JsonFileSetInput) -> bool {
        match self.changed_fields(file).as_ref() {
            Some(paths) => paths.iter().any(|path| {
                field_change_reaches_hash(
                    path,
                    json.fields.as_deref(),
                    json.exclude_fields.as_deref(),
                )
            }),
            None => true,
        }
    }

    #[cfg(test)]
    pub(crate) fn with_json_diff(self, file: &str, paths: Option<Vec<Vec<String>>>) -> Self {
        let _ = self
            .json
            .get_or_try_init(file.to_string(), || Ok::<_, Infallible>(paths));
        self
    }

    #[cfg(test)]
    pub(crate) fn with_ts_config_projects(self, projects: &[&str]) -> Self {
        let _ = self.ts_config.set(TsConfigTouch::Projects(
            projects.iter().map(|p| p.to_string()).collect(),
        ));
        self
    }

    /// Whether `project`'s `TsConfiguration` can hash differently, given that a
    /// root tsconfig is in the diff.
    pub(crate) fn ts_config_changed(&self, project: &str) -> bool {
        match self.ts_config.get_or_init(|| self.ts_config_touch()) {
            TsConfigTouch::All => true,
            TsConfigTouch::Projects(projects) => projects.contains(project),
        }
    }

    fn changed_fields(&self, file: &str) -> Arc<Option<Vec<Vec<String>>>> {
        let Ok(diff) = self.json.get_or_try_init(file.to_string(), || {
            Ok::<_, Infallible>(self.files.both(file).and_then(|(before, after)| {
                Some(changed_field_paths(
                    &json_object(&before)?,
                    &json_object(&after)?,
                ))
            }))
        });
        diff
    }

    fn ts_config_touch(&self) -> TsConfigTouch {
        // The file `getRootTsConfigPath` picks, as the hasher reads it.
        let root = if self
            .files
            .workspace_root
            .join(ROOT_TSCONFIG_FILES[0])
            .exists()
        {
            ROOT_TSCONFIG_FILES[0]
        } else {
            ROOT_TSCONFIG_FILES[1]
        };
        // Another candidate changing may have switched which file is the root.
        let switched = self.changed_files.iter().any(|file| {
            let file = normalize_js_path(file);
            ROOT_TSCONFIG_FILES.contains(&file.as_str()) && file != root
        });
        match (self.graph, self.files.both(root)) {
            (Some(graph), Some((before, after))) if !switched => {
                compare_ts_configs(graph, &before, &after, self.selective)
            }
            _ => TsConfigTouch::All,
        }
    }
}

impl Revisions<'_> {
    /// Both versions of `file`, or `None` when there is no diff to read or a
    /// version is missing.
    fn both(&self, file: &str) -> Option<(Vec<u8>, Vec<u8>)> {
        let revisions = self.revisions?;
        Some((
            self.read(file, Some(&revisions.base))?,
            self.read(file, revisions.head.as_deref())?,
        ))
    }

    /// Relative to the workspace root, whichever directory the command ran in.
    fn read(&self, file: &str, revision: Option<&str>) -> Option<Vec<u8>> {
        let Some(revision) = revision else {
            return std::fs::read(self.workspace_root.join(file)).ok();
        };
        // Never an option to git.
        if revision.starts_with('-') {
            return None;
        }
        let output = create_command("git")
            .arg("show")
            .arg(format!("{revision}:./{file}"))
            .current_dir(self.workspace_root)
            .stderr(Stdio::null())
            .output()
            .ok()?;
        output.status.success().then_some(output.stdout)
    }
}

/// Parsed as the hasher parses it (JSON, else JSONC), so both agree on what a
/// field is. Whole when unparseable or not an object.
fn json_object(bytes: &[u8]) -> Option<Ordered> {
    parse_ordered(std::str::from_utf8(bytes).ok()?)
        .filter(|value| matches!(value, Ordered::Object(_)))
}

/// The field paths `jsonDiff` reports, less a container that stayed a
/// container: its children's changes describe it, and above a kept nested
/// field it would claim a change the field never saw.
fn changed_field_paths(before: &Ordered, after: &Ordered) -> Vec<Vec<String>> {
    json_changes(before, after)
        .into_iter()
        .filter(|change| {
            !(change.kind == MODIFIED
                && matches!(
                    (&change.value.lhs, &change.value.rhs),
                    (Some(Value::Object(_)), Some(Value::Object(_)))
                        | (Some(Value::Array(_)), Some(Value::Array(_)))
                ))
        })
        .map(|change| change.path)
        .collect()
}

/// The root tsconfig split as `NativeTaskHasherImpl` splits it: everything but
/// `compilerOptions.paths`, stringified with key order, and the paths apart.
struct TsConfigParts {
    rest: Ordered,
    paths: HashMap<String, Vec<String>>,
}

fn ts_config_parts(bytes: &[u8]) -> Option<TsConfigParts> {
    let text = std::str::from_utf8(bytes).ok()?;
    let mut rest = parse_ordered(text)?;
    let Ordered::Object(entries) = &mut rest else {
        return None;
    };
    let mut paths = HashMap::new();
    if let Some((_, Ordered::Object(options))) =
        entries.iter_mut().find(|(key, _)| key == "compilerOptions")
    {
        if let Some(index) = options.iter().position(|(key, _)| key == "paths") {
            paths = path_mappings(options.remove(index).1)?;
        }
    }
    Some(TsConfigParts { rest, paths })
}

/// `None` unless every entry maps to a list of strings, as the hasher expects.
fn path_mappings(paths: Ordered) -> Option<HashMap<String, Vec<String>>> {
    let Ordered::Object(entries) = paths else {
        return None;
    };
    entries
        .into_iter()
        .map(|(key, targets)| match targets {
            Ordered::Array(targets) => targets
                .into_iter()
                .map(|target| match target {
                    Ordered::String(target) => Some(target),
                    _ => None,
                })
                .collect::<Option<Vec<_>>>()
                .map(|targets| (key, targets)),
            _ => None,
        })
        .collect()
}

fn compare_ts_configs(
    graph: &HashingProjectGraph,
    before: &[u8],
    after: &[u8],
    selective: bool,
) -> TsConfigTouch {
    match (ts_config_parts(before), ts_config_parts(after)) {
        (Some(before), Some(after))
            if before.rest == after.rest && !drops_a_target(&before.paths, &after.paths) =>
        {
            TsConfigTouch::Projects(if selective {
                projects_with_changed_paths(graph, &before.paths, &after.paths)
            } else {
                projects_gaining_a_key(graph, &before.paths, &after.paths)
            })
        }
        _ => TsConfigTouch::All,
    }
}

/// Whether a key has fewer targets than before, a removed key included. A
/// project that imported it lost its edge to the project behind it, so the
/// head graph links it to no touched instruction, and its own files did not
/// change. Like legacy affected on a deleted path, every project is touched.
fn drops_a_target(
    paths_before: &HashMap<String, Vec<String>>,
    paths_after: &HashMap<String, Vec<String>>,
) -> bool {
    paths_before
        .iter()
        .any(|(key, before)| before.len() > targets(paths_after, key).len())
}

/// The projects whose paths entries, as `hash_tsconfig_selectively` filters
/// them, differ between the two versions: per changed key, the owners whose
/// own targets changed. Only changed keys are walked, not every project.
fn projects_with_changed_paths(
    graph: &HashingProjectGraph,
    paths_before: &HashMap<String, Vec<String>>,
    paths_after: &HashMap<String, Vec<String>>,
) -> HashSet<String> {
    // The hasher's own mapping, so ownership agrees with the hash.
    let mappings = create_project_root_mappings(&graph.nodes);
    let keys: HashSet<&String> = paths_before.keys().chain(paths_after.keys()).collect();
    let mut projects = HashSet::new();
    for key in keys {
        let (before, after) = (targets(paths_before, key), targets(paths_after, key));
        if before == after {
            continue;
        }
        let (before, after) = (by_owner(before, &mappings), by_owner(after, &mappings));
        for owner in before.keys().chain(after.keys()) {
            if before.get(owner) != after.get(owner) {
                projects.insert(owner.to_string());
            }
        }
    }
    projects
}

/// The projects that a key points into and did not before. No task hashes the
/// paths here, but the key's importers now depend on such a project, so
/// touching it reaches them through their dependency inputs.
fn projects_gaining_a_key(
    graph: &ProjectGraph,
    paths_before: &HashMap<String, Vec<String>>,
    paths_after: &HashMap<String, Vec<String>>,
) -> HashSet<String> {
    let mappings = create_project_root_mappings(&graph.nodes);
    let mut projects = HashSet::new();
    for (key, after) in paths_after {
        let before = targets(paths_before, key);
        if before == after.as_slice() {
            continue;
        }
        let before = by_owner(before, &mappings);
        for owner in by_owner(after, &mappings).into_keys() {
            if !before.contains_key(owner) {
                projects.insert(owner.to_string());
            }
        }
    }
    projects
}

fn targets<'a>(paths: &'a HashMap<String, Vec<String>>, key: &str) -> &'a [String] {
    paths.get(key).map_or(&[], Vec::as_slice)
}

/// `targets` grouped by owning project, in their order.
fn by_owner<'a>(
    targets: &'a [String],
    mappings: &'a HashMap<String, String>,
) -> HashMap<&'a str, Vec<&'a str>> {
    let mut owned: HashMap<&str, Vec<&str>> = HashMap::new();
    for target in targets {
        if let Some(owner) = find_project_for_path(target, mappings) {
            owned.entry(owner).or_default().push(target);
        }
    }
    owned
}

/// Mirrors `filter_json_value`: `fields` keep dot paths, `exclude_fields` then
/// drop them. A change reaches the hash unless it sits inside an excluded
/// subtree or outside every kept path.
fn field_change_reaches_hash(
    path: &[String],
    fields: Option<&[String]>,
    exclude_fields: Option<&[String]>,
) -> bool {
    let segments = |field: &str| -> Vec<String> { field.split('.').map(String::from).collect() };
    let starts_with = |long: &[String], short: &[String]| long.starts_with(short);
    if exclude_fields
        .into_iter()
        .flatten()
        .any(|excluded| starts_with(path, &segments(excluded)))
    {
        return false;
    }
    match fields {
        None => true,
        Some(fields) => fields.iter().any(|field| {
            let field = segments(field);
            starts_with(path, &field) || starts_with(&field, path)
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::native::test_utils::{graph_of_roots, strings};

    fn path(p: &str) -> Vec<String> {
        p.split('.').map(String::from).collect()
    }

    fn reaches(change: &str, fields: Option<&[&str]>, excluded: Option<&[&str]>) -> bool {
        let fields = fields.map(strings);
        let excluded = excluded.map(strings);
        field_change_reaches_hash(&path(change), fields.as_deref(), excluded.as_deref())
    }

    #[test]
    fn a_kept_field_or_anything_inside_it_reaches_the_hash() {
        assert!(reaches("version", Some(&["version"]), None));
        assert!(reaches("scripts.build", Some(&["scripts"]), None));
        assert!(!reaches("description", Some(&["version"]), None));
    }

    /// Replacing `compilerOptions` wholesale can change the kept `compilerOptions.target`.
    #[test]
    fn a_change_above_a_kept_nested_field_reaches_the_hash() {
        assert!(reaches(
            "compilerOptions",
            Some(&["compilerOptions.target"]),
            None
        ));
        assert!(reaches(
            "compilerOptions.target",
            Some(&["compilerOptions.target"]),
            None
        ));
        assert!(!reaches(
            "compilerOptions.lib",
            Some(&["compilerOptions.target"]),
            None
        ));
    }

    #[test]
    fn a_change_inside_an_excluded_subtree_does_not() {
        assert!(!reaches("scripts.build", None, Some(&["scripts"])));
        assert!(reaches("version", None, Some(&["scripts"])));
        // Excluding a child leaves a change to its parent in the hash.
        assert!(reaches("scripts", None, Some(&["scripts.build"])));
        assert!(!reaches(
            "scripts.build",
            Some(&["scripts"]),
            Some(&["scripts.build"])
        ));
    }

    /// Dot notation always splits, as the hasher's lookup does.
    #[test]
    fn a_key_containing_a_dot_is_not_a_nested_field() {
        let change = vec!["a.b".to_string()];
        let fields = strings(&["a.b"]);
        assert!(!field_change_reaches_hash(&change, Some(&fields), None));
    }

    fn version_only() -> JsonFileSetInput {
        JsonFileSetInput {
            project_name: None,
            json_path: "{workspaceRoot}/package.json".into(),
            fields: Some(strings(&["version"])),
            exclude_fields: None,
        }
    }

    #[test]
    fn a_file_compared_as_a_whole_or_not_at_all_counts_as_changed() {
        let contents = ChangedContents::default().with_json_diff("package.json", None);
        assert!(contents.json_file_changed("package.json", &version_only()));
        assert!(contents.json_file_changed("other/package.json", &version_only()));
    }

    #[test]
    fn changed_field_paths_are_the_leaves_that_moved() {
        let before =
            parse_ordered(r#"{ "a": { "b": 1, "c": 2 }, "list": [1, 2], "gone": 1 }"#).unwrap();
        let after =
            parse_ordered(r#"{ "a": { "b": 1, "c": 3 }, "list": [1, 3], "new": 1 }"#).unwrap();
        let mut changed = changed_field_paths(&before, &after);
        changed.sort();
        assert_eq!(
            changed,
            [vec!["a", "c"], vec!["gone"], vec!["list", "1"], vec!["new"]]
                .map(|path| path.into_iter().map(String::from).collect::<Vec<_>>())
        );
    }

    /// A git repo whose `HEAD` has `committed` as package.json and whose working
    /// tree has `on_disk`.
    fn repo(committed: &str, on_disk: &str) -> assert_fs::TempDir {
        let dir = assert_fs::TempDir::new().unwrap();
        let git = |args: &[&str]| {
            let status = std::process::Command::new("git")
                .args([
                    "-c",
                    "user.name=t",
                    "-c",
                    "user.email=t@t",
                    "-c",
                    "commit.gpgsign=false",
                ])
                .args(args)
                .current_dir(dir.path())
                .stdout(Stdio::null())
                .status()
                .unwrap();
            assert!(status.success());
        };
        git(&["init", "-q"]);
        std::fs::write(dir.path().join("package.json"), committed).unwrap();
        git(&["add", "."]);
        git(&["commit", "-q", "-m", "base"]);
        std::fs::write(dir.path().join("package.json"), on_disk).unwrap();
        dir
    }

    fn changed_against_head(dir: &Path, head: Option<&str>) -> bool {
        let root = dir.to_str().unwrap();
        let revisions = FileRevisions {
            base: "HEAD".into(),
            head: head.map(String::from),
        };
        let graph = graph_of_roots(&[]);
        ChangedContents::new(&graph, root, Some(&revisions), &[], None, false)
            .json_file_changed("package.json", &version_only())
    }

    #[test]
    fn reads_the_base_from_git_and_the_head_from_the_working_tree() {
        let unrelated = repo(
            r#"{ "version": "1", "description": "a" }"#,
            r#"{ "version": "1", "description": "b" }"#,
        );
        assert!(!changed_against_head(unrelated.path(), None));
        let bumped = repo(r#"{ "version": "1" }"#, r#"{ "version": "2" }"#);
        assert!(changed_against_head(bumped.path(), None));
    }

    /// Parsed as the hasher parses it: comments and trailing commas are fine.
    #[test]
    fn parses_jsonc_like_the_hasher() {
        let dir = repo(
            "{ \"version\": \"1\" }",
            "{\n  // note\n  \"version\": \"1\",\n  \"description\": \"b\",\n}",
        );
        assert!(!changed_against_head(dir.path(), None));
    }

    #[test]
    fn a_version_that_cannot_be_read_counts_the_file_as_changed() {
        let dir = repo(r#"{ "version": "1" }"#, r#"{ "version": "1" }"#);
        // `head` names a commit that does not exist.
        assert!(changed_against_head(dir.path(), Some("does-not-exist")));
        // An option-like revision is never handed to git.
        assert!(changed_against_head(dir.path(), Some("--output=x")));
        std::fs::write(dir.path().join("package.json"), "[1]").unwrap();
        assert!(changed_against_head(dir.path(), None));
    }

    /// A root tsconfig mapping `@ws/a` and `@ws/b`, with `extra` spliced into its
    /// `compilerOptions` before `paths`.
    fn tsconfig(a_target: &str, extra: &str) -> Vec<u8> {
        format!(
            r#"{{
  // comments are fine
  "compilerOptions": {{
    {extra}
    "paths": {{
      "@ws/a": ["{a_target}"],
      "@ws/b": ["libs/b/src/index.ts"]
    }},
  }},
}}"#
        )
        .into_bytes()
    }

    fn touched(before: &[u8], after: &[u8], selective: bool) -> Vec<&'static str> {
        let g = graph_of_roots(&[("a", "libs/a"), ("b", "libs/b")]);
        let touch = compare_ts_configs(&g, before, after, selective);
        ["a", "b"]
            .into_iter()
            .filter(|project| match &touch {
                TsConfigTouch::All => true,
                TsConfigTouch::Projects(projects) => projects.contains(*project),
            })
            .collect()
    }

    #[test]
    fn a_selectively_hashed_paths_change_touches_only_the_project_it_maps_into() {
        let before = tsconfig("libs/a/src/index.ts", "");
        let after = tsconfig("libs/a/src/main.ts", "");
        assert_eq!(touched(&before, &after, true), ["a"]);
    }

    /// Without selective hashing no task hashes the paths at all.
    #[test]
    fn a_target_moved_within_its_project_touches_nothing_when_paths_are_not_hashed() {
        let before = tsconfig("libs/a/src/index.ts", "");
        let after = tsconfig("libs/a/src/main.ts", "");
        assert!(touched(&before, &after, false).is_empty());
    }

    #[test]
    fn a_key_moved_to_another_project_touches_that_project_either_way() {
        let before = tsconfig("libs/a/src/index.ts", "");
        let after = tsconfig("libs/b/src/a.ts", "");
        assert_eq!(touched(&before, &after, true), ["a", "b"]);
        assert_eq!(touched(&before, &after, false), ["b"]);
    }

    /// A root tsconfig with these `paths` entries and nothing else.
    fn tsconfig_with_paths(paths: &str) -> Vec<u8> {
        format!(r#"{{ "compilerOptions": {{ "paths": {{ {paths} }} }} }}"#).into_bytes()
    }

    #[test]
    fn a_removed_or_renamed_key_touches_every_project_either_way() {
        let before = tsconfig_with_paths(
            r#""@ws/a": ["libs/a/src/index.ts"], "@ws/b": ["libs/b/src/index.ts"]"#,
        );
        let removed = tsconfig_with_paths(r#""@ws/b": ["libs/b/src/index.ts"]"#);
        let renamed = tsconfig_with_paths(
            r#""@ws/a2": ["libs/a/src/index.ts"], "@ws/b": ["libs/b/src/index.ts"]"#,
        );
        for selective in [true, false] {
            assert_eq!(touched(&before, &removed, selective), ["a", "b"]);
            assert_eq!(touched(&before, &renamed, selective), ["a", "b"]);
        }
    }

    #[test]
    fn a_key_that_loses_a_target_touches_every_project() {
        let before = tsconfig_with_paths(r#""@ws/*": ["libs/a/src/*", "libs/b/src/*"]"#);
        let after = tsconfig_with_paths(r#""@ws/*": ["libs/b/src/*"]"#);
        assert_eq!(touched(&before, &after, true), ["a", "b"]);
    }

    #[test]
    fn a_new_key_touches_only_the_project_it_maps_into_either_way() {
        let before = tsconfig_with_paths(r#""@ws/b": ["libs/b/src/index.ts"]"#);
        let after = tsconfig_with_paths(
            r#""@ws/a": ["libs/a/src/index.ts"], "@ws/b": ["libs/b/src/index.ts"]"#,
        );
        for selective in [true, false] {
            assert_eq!(touched(&before, &after, selective), ["a"]);
        }
    }

    #[test]
    fn any_other_change_touches_every_project_either_way() {
        let before = tsconfig("libs/a/src/index.ts", r#""strict": false,"#);
        let after = tsconfig("libs/a/src/index.ts", r#""strict": true,"#);
        for selective in [true, false] {
            assert_eq!(touched(&before, &after, selective), ["a", "b"]);
        }
    }

    /// The hash is of `JSON.stringify`'s text, so a reorder changes it.
    #[test]
    fn a_reordered_key_touches_every_project() {
        let before = tsconfig(
            "libs/a/src/index.ts",
            r#""strict": true, "target": "es2022","#,
        );
        let after = tsconfig(
            "libs/a/src/index.ts",
            r#""target": "es2022", "strict": true,"#,
        );
        assert_eq!(touched(&before, &after, true), ["a", "b"]);
    }

    #[test]
    fn a_comment_only_change_touches_nothing() {
        let before = tsconfig("libs/a/src/index.ts", "");
        let after = tsconfig("libs/a/src/index.ts", "// a new comment");
        assert!(touched(&before, &after, true).is_empty());
    }

    #[test]
    fn a_tsconfig_that_cannot_be_split_touches_every_project() {
        let before = tsconfig("libs/a/src/index.ts", "");
        assert_eq!(touched(&before, b"[1]", true), ["a", "b"]);
        let bad_paths = br#"{ "compilerOptions": { "paths": { "@ws/a": "libs/a" } } }"#;
        assert_eq!(touched(&before, bad_paths, true), ["a", "b"]);
        assert!(ChangedContents::default().ts_config_changed("b"));
    }

    /// A key can point into several projects; only those whose own targets moved changed.
    #[test]
    fn a_shared_key_touches_only_the_project_whose_target_moved() {
        let g = graph_of_roots(&[("a", "libs/a"), ("b", "libs/b")]);
        let paths =
            |a: &str| HashMap::from([("@ws/*".to_string(), strings(&[a, "libs/b/src/index.ts"]))]);
        let projects = projects_with_changed_paths(
            &g,
            &paths("libs/a/src/index.ts"),
            &paths("libs/a/src/main.ts"),
        );
        assert_eq!(projects, HashSet::from(["a".to_string()]));
    }
}
