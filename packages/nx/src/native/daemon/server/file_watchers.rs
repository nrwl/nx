//! `nx watch` subscriptions, answered from the daemon's own graph and change
//! batches. Mirrors `file-watching/file-watcher-sockets.ts`, `glob-filter.ts`
//! and `changed-projects.ts`.

use std::collections::{HashMap, HashSet};

use globset::{GlobBuilder, GlobSet, GlobSetBuilder};
use indexmap::{IndexMap, IndexSet};
use serde::Serialize;

use crate::daemon::messages::{FileWatcherConfig, WatchProjects};
use crate::glob::glob_transform::convert_glob;
use crate::ipc::value::DaemonValue;
use crate::project_graph::{ProjectGraph, ProjectGraphProjectNode};
use crate::utils::{MatchRules, MatchableProjects, find_matching_projects};
use crate::workspace::context::ChangeBatch;

use super::reply;
use super::state::{ClientOut, State};
use super::{frame, log};

pub struct FileWatcher {
    config: FileWatcherConfig,
    include: Option<GlobSet>,
    exclude: Option<GlobSet>,
    warned_about_dropped_batch: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ChangedFile {
    path: String,
    #[serde(rename = "type")]
    kind: &'static str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Changed<'a> {
    changed_projects: Vec<&'a str>,
    changed_files: Vec<&'a ChangedFile>,
}

/// Registers `id`'s subscription, returning the reply to send, if any. A
/// client that sent no `registration_id` expects only changes.
pub fn register(
    state: &State,
    id: u32,
    config: FileWatcherConfig,
    registration_id: Option<String>,
) -> Option<Vec<u8>> {
    let compiled =
        compile_globs(config.include_files.as_deref(), "--includeFiles").and_then(|include| {
            compile_globs(config.exclude_files.as_deref(), "--excludeFiles")
                .map(|exclude| (include, exclude))
        });
    match (compiled, registration_id) {
        (Ok((include, exclude)), registration_id) => {
            state.file_watchers.lock().insert(
                id,
                FileWatcher {
                    config,
                    include,
                    exclude,
                    warned_about_dropped_batch: false,
                },
            );
            let registration_id = registration_id?;
            reply::encode(&serde_json::json!({
                "type": "FILE_WATCHER_REGISTERED",
                "registrationId": registration_id,
            }))
            .ok()
        }
        (Err(message), Some(registration_id)) => {
            log(format!("Rejecting file watcher registration. {message}"));
            reply::encode(&serde_json::json!({
                "type": "FILE_WATCHER_REGISTRATION_FAILED",
                "registrationId": registration_id,
                "message": message,
            }))
            .ok()
        }
        (Err(message), None) => Some(reply::error("[REGISTER_FILE_WATCHER]", &message)),
    }
}

/// Tells every subscription about the changes in `batch` it watches.
pub fn notify(state: &State, batch: &ChangeBatch) {
    let mut watchers = state.file_watchers.lock();
    if watchers.is_empty() {
        return;
    }
    let changed = batch
        .created_files
        .iter()
        .map(|f| (f.file.as_str(), "create"))
        .chain(
            batch
                .updated_files
                .iter()
                .map(|f| (f.file.as_str(), "update")),
        )
        .chain(batch.deleted_files.iter().map(|f| (f.as_str(), "delete")))
        .map(|(path, kind)| ChangedFile {
            path: path.to_owned(),
            kind,
        });
    let build = state.latest_build.lock().clone();
    let graph: Option<&ProjectGraph> = build.as_ref().map(|(_, build)| build.graph().as_ref());
    let (projects, global_files) = by_project(changed, graph);
    let mut matchable: Option<GraphProjects> = None;

    for (id, watcher) in watchers.iter_mut() {
        let mut selected = Selected::default();
        match &watcher.config.watch_projects {
            WatchProjects::All(_) => selected.add(js_key_order(&projects), watcher),
            WatchProjects::Named(patterns) => {
                let Some(graph) = graph else {
                    log("A file watcher was skipped: the project graph has not been computed");
                    continue;
                };
                let matchable = matchable.get_or_insert_with(|| GraphProjects::new(graph));
                let watched = watched_projects(
                    graph,
                    matchable,
                    patterns,
                    watcher.config.include_dependencies == Some(true),
                );
                let files = watched
                    .iter()
                    .filter_map(|name| projects.get_key_value(*name))
                    .map(|(name, files)| (name.as_str(), files.as_slice()));
                selected.add(files, watcher);
            }
        }
        if watcher.config.include_global_workspace_files == Some(true) {
            selected.considered += global_files.len();
            selected
                .files
                .extend(global_files.iter().filter(|f| watcher.allows(&f.path)));
        }

        if !selected.projects.is_empty() || !selected.files.is_empty() {
            if let Ok(push) = reply::encode(&Changed {
                changed_projects: selected.projects,
                changed_files: selected.files,
            }) {
                state.write_to_client(*id, ClientOut::Bytes(frame(&push)));
            }
        } else if watcher.has_filters() && selected.considered > 0 {
            report_dropped_batch(state, *id, watcher, selected.considered);
        }
    }
}

/// The watch failed, so no further changes will arrive.
pub fn notify_error(state: &State, message: &str) {
    let Ok(push) = reply::encode(&serde_json::json!({ "watcherError": message })) else {
        return;
    };
    let push = frame(&push);
    for id in state.file_watchers.lock().keys() {
        state.write_to_client(*id, ClientOut::Bytes(push.clone()));
    }
}

impl FileWatcher {
    fn has_filters(&self) -> bool {
        self.include.is_some() || self.exclude.is_some()
    }

    fn allows(&self, path: &str) -> bool {
        self.include
            .as_ref()
            .is_none_or(|include| include.is_match(path))
            && !self
                .exclude
                .as_ref()
                .is_some_and(|exclude| exclude.is_match(path))
    }
}

#[derive(Default)]
struct Selected<'a> {
    projects: Vec<&'a str>,
    files: Vec<&'a ChangedFile>,
    considered: usize,
}

impl<'a> Selected<'a> {
    fn add(
        &mut self,
        projects: impl IntoIterator<Item = (&'a str, &'a [ChangedFile])>,
        watcher: &FileWatcher,
    ) {
        for (project, files) in projects {
            self.considered += files.len();
            let before = self.files.len();
            self.files
                .extend(files.iter().filter(|f| watcher.allows(&f.path)));
            if self.files.len() > before {
                self.projects.push(project);
            }
        }
    }
}

/// Each changed file under the project whose root contains it, or global.
fn by_project(
    changed: impl Iterator<Item = ChangedFile>,
    graph: Option<&ProjectGraph>,
) -> (IndexMap<String, Vec<ChangedFile>>, Vec<ChangedFile>) {
    let roots: HashMap<&str, &str> = graph
        .map(|graph| {
            graph
                .nodes
                .iter()
                .map(|(name, node)| (normalize_root(node_root(node)), name.as_str()))
                .collect()
        })
        .unwrap_or_default();
    let mut projects: IndexMap<String, Vec<ChangedFile>> = IndexMap::new();
    let mut global = Vec::new();
    for file in changed {
        match project_for_path(&file.path, &roots) {
            Some(project) => projects.entry(project.to_owned()).or_default().push(file),
            None => global.push(file),
        }
    }
    (projects, global)
}

fn normalize_root(root: &str) -> &str {
    match root {
        "" => ".",
        root => root.strip_suffix('/').unwrap_or(root),
    }
}

/// `findProjectForPath`: the nearest directory, then the root, that is a
/// project's root.
fn project_for_path<'a>(path: &str, roots: &HashMap<&str, &'a str>) -> Option<&'a str> {
    let mut current = path;
    loop {
        if let Some(project) = roots.get(current) {
            return Some(project);
        }
        match current.rfind('/') {
            Some(slash) => current = &current[..slash],
            None => return roots.get(".").copied(),
        }
    }
}

/// The order a plain JS object iterates its keys in: integer-like keys
/// ascending, then the rest as inserted.
fn js_key_order(projects: &IndexMap<String, Vec<ChangedFile>>) -> Vec<(&str, &[ChangedFile])> {
    let index = |key: &str| {
        key.parse::<u32>()
            .ok()
            .filter(|n| *n != u32::MAX && n.to_string() == key)
    };
    let mut ordered: Vec<_> = projects
        .iter()
        .map(|(name, files)| (name.as_str(), files.as_slice()))
        .collect();
    ordered.sort_by_key(|(name, _)| index(name).map_or((1, 0), |n| (0, n)));
    ordered
}

/// The matched projects in match order, then each one's dependencies.
fn watched_projects<'a>(
    graph: &'a ProjectGraph,
    matchable: &GraphProjects,
    patterns: &[String],
    include_dependencies: bool,
) -> IndexSet<&'a str> {
    let patterns: Vec<&str> = patterns.iter().map(String::as_str).collect();
    let mut watched: IndexSet<&str> =
        find_matching_projects(&patterns, matchable, MatchRules::TypeScript)
            .unwrap_or_default()
            .into_iter()
            .filter_map(|name| graph.nodes.get_key_value(name).map(|(k, _)| k.as_str()))
            .collect();
    if include_dependencies {
        let mut index = 0;
        while index < watched.len() {
            let mut dependencies = IndexSet::new();
            collect_dependencies(graph, watched[index], &mut dependencies);
            watched.extend(dependencies);
            index += 1;
        }
    }
    watched
}

/// `findAllProjectNodeDependencies`, preorder, internal nodes only.
fn collect_dependencies<'a>(graph: &'a ProjectGraph, project: &str, found: &mut IndexSet<&'a str>) {
    let externals: HashSet<&str> = graph
        .external_nodes
        .iter()
        .flatten()
        .map(|(name, _)| name.as_str())
        .collect();
    // Each dependency, then its own, before the next sibling.
    fn visit<'a>(
        graph: &'a ProjectGraph,
        project: &str,
        externals: &HashSet<&str>,
        found: &mut IndexSet<&'a str>,
    ) {
        for dependency in graph.dependencies.get(project).into_iter().flatten() {
            let target = dependency.target.as_str();
            if found.contains(target) || externals.contains(target) {
                continue;
            }
            found.insert(target);
            visit(graph, target, externals, found);
        }
    }
    visit(graph, project, &externals, found);
}

fn node_root(node: &ProjectGraphProjectNode) -> &str {
    node.data
        .raw()
        .get("root")
        .and_then(DaemonValue::as_str)
        .unwrap_or_default()
}

/// What pattern matching reads of each project in the graph.
struct GraphProjects<'a>(IndexMap<&'a str, (&'a str, Vec<String>)>);

impl<'a> GraphProjects<'a> {
    fn new(graph: &'a ProjectGraph) -> Self {
        let tags = |node: &ProjectGraphProjectNode| {
            node.data
                .raw()
                .get("tags")
                .and_then(DaemonValue::as_array)
                .into_iter()
                .flatten()
                .filter_map(DaemonValue::as_str)
                .map(str::to_owned)
                .collect()
        };
        Self(
            graph
                .nodes
                .iter()
                .map(|(name, node)| (name.as_str(), (node_root(node), tags(node))))
                .collect(),
        )
    }
}

impl MatchableProjects for GraphProjects<'_> {
    fn names(&self) -> Vec<&str> {
        self.0.keys().copied().collect()
    }

    fn key(&self, name: &str) -> Option<&str> {
        self.0.get_key_value(name).map(|(k, _)| *k)
    }

    fn root(&self, name: &str) -> Option<&str> {
        self.0.get(name).map(|(root, _)| *root)
    }

    fn tags(&self, name: &str) -> &[String] {
        self.0
            .get(name)
            .map(|(_, tags)| tags.as_slice())
            .unwrap_or_default()
    }
}

fn report_dropped_batch(state: &State, id: u32, watcher: &mut FileWatcher, considered: usize) {
    let details = format!(
        "includeFiles={} excludeFiles={}",
        json_list(watcher.config.include_files.as_deref()),
        json_list(watcher.config.exclude_files.as_deref()),
    );
    log(format!(
        "File filter dropped all {considered} changed file(s); no command will run. {details}"
    ));
    if watcher.warned_about_dropped_batch {
        return;
    }
    watcher.warned_about_dropped_batch = true;
    let message = format!(
        "nx watch: the --includeFiles/--excludeFiles filter dropped all {considered} changed file(s), so the command did not run. {details}. \
Patterns are matched against workspace-root-relative paths, so use \"**/*.ts\" rather than \"*.ts\" to match nested files. \
(Only reported once per watch.)"
    );
    if let Ok(push) = reply::encode(
        &serde_json::json!({ "type": "EMIT_LOG", "message": message, "level": "warn" }),
    ) {
        state.write_to_client(id, ClientOut::Bytes(frame(&push)));
    }
}

fn json_list(patterns: Option<&[String]>) -> String {
    serde_json::to_string(patterns.unwrap_or_default()).unwrap_or_default()
}

/// `compileGlobs`: none for an empty list, as minimatch with `dot: true`.
fn compile_globs(patterns: Option<&[String]>, flag: &str) -> Result<Option<GlobSet>, String> {
    let patterns = patterns.unwrap_or_default();
    if patterns.is_empty() {
        return Ok(None);
    }
    let mut set = GlobSetBuilder::new();
    for pattern in patterns {
        for glob in globs_for(normalize_glob(pattern, flag)?) {
            set.add(glob);
        }
    }
    set.build().map(Some).map_err(|e| e.to_string())
}

/// `normalizeWatchGlob`.
fn normalize_glob<'a>(pattern: &'a str, flag: &str) -> Result<&'a str, String> {
    let mut normalized = pattern;
    while let Some(rest) = normalized.strip_prefix("./") {
        normalized = rest;
    }
    let quoted = serde_json::to_string(pattern).unwrap_or_default();
    if normalized.starts_with('!') {
        let opposite = if flag == "--includeFiles" {
            "--excludeFiles"
        } else {
            "--includeFiles"
        };
        return Err(format!(
            "Invalid {flag} pattern {quoted}: negated patterns are not supported. Use {opposite} to express the opposite set."
        ));
    }
    if normalized.trim().is_empty() {
        return Err(format!(
            "Invalid {flag} pattern {quoted}: the pattern is empty, so it would match no files."
        ));
    }
    Ok(normalized)
}

/// The globs one minimatch pattern matches as. Extglobs expand through nx's
/// transform; a pattern globset cannot parse matches itself literally, as
/// minimatch reads an unclosed class.
fn globs_for(pattern: &str) -> Vec<globset::Glob> {
    let build = |pattern: &str| {
        GlobBuilder::new(pattern)
            .literal_separator(true)
            .backslash_escape(true)
            .build()
    };
    let is_extglob = ["?(", "*(", "+(", "@(", "!("]
        .iter()
        .any(|start| pattern.contains(start));
    let expanded = if is_extglob {
        convert_glob(pattern).unwrap_or_else(|_| vec![pattern.to_owned()])
    } else {
        vec![pattern.to_owned()]
    };
    expanded
        .iter()
        .map(|pattern| build(pattern).or_else(|_| build(&globset::escape(pattern))))
        .filter_map(Result::ok)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn matches(pattern: &str, path: &str) -> bool {
        let set = compile_globs(Some(&[pattern.to_owned()]), "--includeFiles")
            .unwrap()
            .unwrap();
        set.is_match(path)
    }

    #[test]
    fn globs_match_like_minimatch_with_dot() {
        assert!(matches("*.ts", "a.ts"));
        assert!(!matches("*.ts", "libs/a.ts"));
        assert!(matches("**/*.ts", "libs/.config/a.ts"));
        assert!(matches("./libs/**", "libs/a/b.ts"));
        assert!(matches("[!_]*.ts", "a.ts"));
        assert!(!matches("[!_]*.ts", "_a.ts"));
        assert!(matches("{a,b}.ts", "b.ts"));
        assert!(matches("#*#", "#notes#"));
        assert!(matches("libs/@(a|b)/*.ts", "libs/b/x.ts"));
        assert!(matches("[abc", "[abc"));
    }

    #[test]
    fn rejects_negated_and_empty_patterns() {
        let error = compile_globs(Some(&["!*.ts".into()]), "--includeFiles").unwrap_err();
        assert_eq!(
            error,
            r#"Invalid --includeFiles pattern "!*.ts": negated patterns are not supported. Use --excludeFiles to express the opposite set."#
        );
        let error = compile_globs(Some(&["./ ".into()]), "--excludeFiles").unwrap_err();
        assert_eq!(
            error,
            r#"Invalid --excludeFiles pattern "./ ": the pattern is empty, so it would match no files."#
        );
    }

    #[test]
    fn files_belong_to_the_nearest_project_root() {
        let roots = HashMap::from([(".", "root"), ("libs/a", "a"), ("libs/a/nested", "nested")]);
        assert_eq!(project_for_path("libs/a/src/x.ts", &roots), Some("a"));
        assert_eq!(
            project_for_path("libs/a/nested/x.ts", &roots),
            Some("nested")
        );
        assert_eq!(project_for_path("package.json", &roots), Some("root"));
        let roots = HashMap::from([("libs/a", "a")]);
        assert_eq!(project_for_path("libs/b/x.ts", &roots), None);
    }

    #[test]
    fn all_projects_iterate_like_a_js_object() {
        let file = || {
            vec![ChangedFile {
                path: String::new(),
                kind: "update",
            }]
        };
        let projects: IndexMap<String, Vec<ChangedFile>> = ["b", "2024", "a", "7", "007"]
            .into_iter()
            .map(|name| (name.to_owned(), file()))
            .collect();
        let order: Vec<&str> = js_key_order(&projects)
            .into_iter()
            .map(|(n, _)| n)
            .collect();
        assert_eq!(order, ["7", "2024", "b", "a", "007"]);
    }

    #[test]
    fn reads_roots_and_tags_from_the_graph() {
        let graph: ProjectGraph = serde_json::from_value(serde_json::json!({
            "nodes": {
                "a": { "type": "lib", "name": "a", "data": { "root": "libs/a", "tags": ["scope:x"] } },
                "b": { "type": "lib", "name": "b", "data": { "root": "libs/b" } }
            },
            "dependencies": {}
        }))
        .unwrap();
        let changed = ["libs/a/x.ts", "libs/b/y.ts", "package.json"].map(|path| ChangedFile {
            path: path.to_owned(),
            kind: "update",
        });
        let (projects, global) = by_project(changed.into_iter(), Some(&graph));
        assert_eq!(projects.keys().collect::<Vec<_>>(), ["a", "b"]);
        assert_eq!(global.len(), 1);

        let matchable = GraphProjects::new(&graph);
        let watched = watched_projects(&graph, &matchable, &["tag:scope:x".into()], false);
        assert_eq!(watched.into_iter().collect::<Vec<_>>(), ["a"]);
        let watched = watched_projects(&graph, &matchable, &["libs/b".into()], false);
        assert_eq!(watched.into_iter().collect::<Vec<_>>(), ["b"]);
    }
}
