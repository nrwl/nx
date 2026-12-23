//! `createTaskGraph` of `tasks-runner/create-task-graph.ts`. The walk is
//! serial, since its order is the graph's order; each task's overrides and
//! outputs are then worked out in parallel.

mod cleanup;
mod depends_on;
mod interpolate;
mod split_target;
mod task;
mod walk;

use std::collections::HashMap;
use std::sync::{Arc, OnceLock};

use indexmap::IndexSet;
use napi::bindgen_prelude::External;
use nx_js_value::{JsObject, JsValue, write_string};
use rayon::prelude::*;
use tracing::trace;

use crate::native::project_graph::hashing::{HashingProjectGraph, Project};
use depends_on::Warning;
use interpolate::InterpolateError;
use walk::{Edge, Node, Walk};

const PLACEHOLDER_SUFFIX: &str = "__nx_dummy_task__";

#[napi(object)]
#[derive(Default)]
pub struct TaskGraphRequest {
    pub project_names: Vec<String>,
    pub targets: Vec<String>,
    pub configuration: Option<String>,
    /// The overrides as JSON
    pub overrides: String,
    /// `dependsOn` by target name, for targets that set none, as JSON
    pub extra_target_dependencies: Option<String>,
    pub exclude_task_dependencies: bool,
    /// Whether to return the overrides each `dependsOn` edge gives its task
    pub record_dependency_overrides: bool,
    /// The targets minimatch expands each `dependsOn` target pattern to, as
    /// JSON. Sent when a call answers `needsTargetPatterns`.
    pub target_patterns: Option<String>,
    /// Each project's configuration by project name, as JSON. Sent when a
    /// call answers `needsProjectData`.
    pub project_data: Option<String>,
}

#[napi(object)]
pub struct TaskGraphWarning {
    pub title: String,
    pub body_lines: Vec<String>,
}

#[napi(object)]
#[derive(Default)]
pub struct TaskGraphResult {
    /// `TaskGraph` as JSON
    pub task_graph: Option<String>,
    /// `DependencyOverrides` as JSON
    pub dependency_overrides: Option<String>,
    /// In the order JS prints them, up to `error`
    pub warnings: Vec<TaskGraphWarning>,
    pub error: Option<String>,
    /// Target patterns of `dependsOn` that only minimatch can expand, and
    /// whose targets were not sent
    pub needs_target_patterns: Vec<String>,
    /// A token reads project configuration that was not sent
    pub needs_project_data: bool,
}

#[napi]
pub fn build_task_graph(
    #[napi(ts_arg_type = "ExternalObject<HashingProjectGraph>")] project_graph: &External<
        Arc<HashingProjectGraph>,
    >,
    request: TaskGraphRequest,
) -> TaskGraphResult {
    build(project_graph, &request)
}

#[derive(Default)]
struct Parsed {
    options: OnceLock<Option<JsObject<JsValue>>>,
    configurations: OnceLock<Option<JsObject<JsValue>>>,
}

/// What one build reads
struct Context<'a> {
    graph: &'a HashingProjectGraph,
    extra: JsObject<JsValue>,
    configuration: Option<String>,
    overrides: Arc<JsValue>,
    target_patterns: HashMap<String, Vec<String>>,
    project_data: Option<JsObject<JsValue>>,
    all_target_names: OnceLock<IndexSet<&'a str>>,
    parsed: Vec<OnceLock<Box<[Parsed]>>>,
}

impl<'a> Context<'a> {
    fn new(graph: &'a HashingProjectGraph, request: &TaskGraphRequest) -> Result<Self, String> {
        let object = |json: Option<&str>, name: &str| match json {
            None => Ok(None),
            Some(json) => match serde_json::from_str::<JsValue>(json) {
                Ok(JsValue::Object(object)) => Ok(Some(object)),
                Ok(JsValue::Null) => Ok(None),
                Ok(_) => Err(format!("{name} must be an object")),
                Err(e) => Err(format!("{name} is not valid JSON: {e}")),
            },
        };
        let overrides = object(Some(&request.overrides), "overrides")?.unwrap_or_default();
        let extra = object(
            request.extra_target_dependencies.as_deref(),
            "extraTargetDependencies",
        )?;
        let target_patterns = match request.target_patterns.as_deref() {
            Some(json) => serde_json::from_str(json)
                .map_err(|e| format!("targetPatterns is not valid JSON: {e}"))?,
            None => HashMap::new(),
        };
        Ok(Self {
            graph,
            target_patterns,
            extra: extra.unwrap_or_default(),
            configuration: request.configuration.clone(),
            overrides: Arc::new(JsValue::Object(overrides)),
            project_data: object(request.project_data.as_deref(), "projectData")?,
            all_target_names: OnceLock::new(),
            parsed: graph.nodes.iter().map(|_| OnceLock::new()).collect(),
        })
    }

    fn project(&self, project: usize) -> (&'a str, &'a Project) {
        let (name, node) = self
            .graph
            .nodes
            .get_index(project)
            .expect("a project index comes from the graph");
        (name, node)
    }

    /// Every target name, in the order the graph first lists it
    fn all_target_names(&self) -> &IndexSet<&'a str> {
        self.all_target_names.get_or_init(|| {
            let nodes = self.graph.nodes.values();
            nodes
                .flat_map(|node| node.targets.keys().map(String::as_str))
                .collect()
        })
    }

    fn parsed(&self, project: usize, target: usize) -> &Parsed {
        let targets = self.parsed[project].get_or_init(|| {
            let (_, node) = self.project(project);
            node.targets.iter().map(|_| Parsed::default()).collect()
        });
        &targets[target]
    }

    fn options(&self, project: usize, target: usize) -> Option<&JsObject<JsValue>> {
        let parsed = self.parsed(project, target).options.get_or_init(|| {
            let target = &self.project(project).1.targets[target];
            let options = serde_json::from_str(target.options.as_deref()?).ok()?;
            match options {
                JsValue::Object(options) => Some(options),
                // The transform sends a script target's options with its script content
                JsValue::Array(packed) if target.executor.as_deref() == Some("nx:run-script") => {
                    match packed.into_iter().next()? {
                        JsValue::Object(options) => Some(options),
                        _ => None,
                    }
                }
                _ => None,
            }
        });
        parsed.as_ref()
    }

    fn configurations(&self, project: usize, target: usize) -> Option<&JsObject<JsValue>> {
        let parsed = self.parsed(project, target).configurations.get_or_init(|| {
            let target = &self.project(project).1.targets[target];
            match serde_json::from_str(target.configurations.as_deref()?).ok()? {
                JsValue::Object(configurations) => Some(configurations),
                _ => None,
            }
        });
        parsed.as_ref()
    }

    /// `projectHasTargetAndConfiguration`
    fn has_configuration(&self, project: usize, target: usize, configuration: &str) -> bool {
        self.configurations(project, target)
            .and_then(|configurations| configurations.get(configuration))
            .is_some_and(JsValue::truthy)
    }

    /// `configuration in target.configurations`
    fn has_configuration_key(&self, project: &str, target: &str, configuration: &str) -> bool {
        let Some((project, _, node)) = self.graph.nodes.get_full(project) else {
            return false;
        };
        node.targets.get_index_of(target).is_some_and(|target| {
            self.configurations(project, target)
                .is_some_and(|configurations| configurations.contains(configuration))
        })
    }

    /// `None` when the projects' configuration was not sent
    fn project_data(&self, project: &str) -> Option<Option<&JsObject<JsValue>>> {
        let data = self.project_data.as_ref()?;
        Some(data.get(project).and_then(JsValue::as_object))
    }
}

fn build(graph: &HashingProjectGraph, request: &TaskGraphRequest) -> TaskGraphResult {
    let cx = match Context::new(graph, request) {
        Ok(cx) => cx,
        Err(error) => {
            return TaskGraphResult {
                error: Some(error),
                ..Default::default()
            };
        }
    };
    let mut walk = Walk::new(&cx, request.record_dependency_overrides);
    let walked = walk.run(&request.project_names, &request.targets);
    let created = walk.created;
    let Walk {
        nodes,
        replaced,
        mut dependencies,
        mut continuous,
        warnings,
        recorded,
        planner,
        ..
    } = walk;
    if !planner.unknown_patterns.is_empty() {
        return TaskGraphResult {
            needs_target_patterns: planner.unknown_patterns.into_iter().collect(),
            ..Default::default()
        };
    }

    let finish = |node: &Node| (!node.is_placeholder()).then(|| task_json(&cx, node));
    let tasks: Vec<_> = nodes.par_iter().map(finish).collect();
    let replaced_tasks: Vec<_> = replaced.iter().map(finish).collect();
    let all = || {
        tasks
            .iter()
            .zip(&nodes)
            .chain(replaced_tasks.iter().zip(&replaced))
    };
    if all().any(|(task, _)| matches!(task, Some(Err(InterpolateError::NeedsProjectData)))) {
        return TaskGraphResult {
            needs_project_data: true,
            ..Default::default()
        };
    }
    // JS finishes each task as the walk creates it, so a task's error comes
    // before any the walk met later
    let failed = all()
        .filter_map(|(task, node)| match task {
            Some(Err(InterpolateError::Message(message))) => Some((node.created, message)),
            _ => None,
        })
        .min_by_key(|(created, _)| *created);
    let failed = failed.or_else(|| Some((created, walked.as_ref().err()?)));
    let warnings = |until: usize| {
        let warnings = warnings.iter().filter(|(created, _)| *created <= until);
        warnings
            .map(|(_, Warning { title, body })| TaskGraphWarning {
                title: title.clone(),
                body_lines: vec![body.clone()],
            })
            .collect()
    };
    if let Some((created, error)) = failed {
        return TaskGraphResult {
            warnings: warnings(created),
            error: Some(error.clone()),
            ..Default::default()
        };
    }
    let initial = walked.expect("an error was returned above");

    let is_placeholder: Vec<bool> = nodes.iter().map(Node::is_placeholder).collect();
    let mut kept: Vec<bool> = is_placeholder
        .iter()
        .map(|placeholder| !placeholder)
        .collect();
    if request.exclude_task_dependencies {
        kept = vec![false; nodes.len()];
        for task in &initial {
            kept[*task] = true;
        }
        for edges in dependencies.iter_mut().chain(continuous.iter_mut()) {
            edges.retain(|edge| kept[edge.to]);
        }
        for task in (0..nodes.len()).filter(|task| !kept[*task]) {
            dependencies[task].clear();
            continuous[task].clear();
        }
    }
    let ids: Vec<&str> = nodes.iter().map(|node| node.id.as_str()).collect();
    cleanup::remove_placeholders(
        &ids,
        &is_placeholder,
        &mut [&mut dependencies, &mut continuous],
    );

    let mut json = String::from(r#"{"roots":["#);
    let roots = (0..nodes.len()).filter(|task| {
        kept[*task] && dependencies[*task].is_empty() && continuous[*task].is_empty()
    });
    push_joined(&mut json, roots, |json, task| push_string(json, ids[task]));
    json.push_str(r#"],"tasks":{"#);
    let kept_tasks = || (0..nodes.len()).filter(|task| kept[*task]);
    push_joined(&mut json, kept_tasks(), |json, task| {
        push_string(json, ids[task]);
        json.push(':');
        match &tasks[task] {
            Some(Ok(task)) => json.push_str(task),
            _ => unreachable!("a kept task was finished without an error"),
        }
    });
    for (name, graph) in [
        ("dependencies", &dependencies),
        ("continuousDependencies", &continuous),
    ] {
        json.push_str(&format!(r#"}},"{name}":{{"#));
        push_joined(&mut json, kept_tasks(), |json, task| {
            push_string(json, ids[task]);
            json.push_str(":[");
            push_joined(json, graph[task].iter(), |json, edge| {
                push_edge(json, edge, &ids)
            });
            json.push(']');
        });
    }
    json.push_str("}}");

    let dependency_overrides = recorded.map(|recorded| {
        let mut json = String::from("{");
        push_joined(&mut json, recorded.iter(), |json, (to, edges)| {
            push_string(json, ids[*to]);
            json.push_str(":[");
            push_joined(json, edges.iter(), |json, edge| {
                json.push_str(r#"{"from":"#);
                push_string(json, &edge.from);
                json.push_str(r#","overrides":"#);
                json.push_str(&edge.overrides.stringify());
                json.push('}');
            });
            json.push(']');
        });
        json.push('}');
        json
    });

    trace!("task graph built: {} tasks", kept_tasks().count());
    TaskGraphResult {
        task_graph: Some(json),
        dependency_overrides,
        warnings: warnings(created),
        ..Default::default()
    }
}

/// A `Task` as JSON, with its keys in the order JS sets them
fn task_json(cx: &Context, node: &Node) -> Result<String, InterpolateError> {
    let finished = task::finish(cx, node)?;
    let (project_name, project) = cx.project(node.project);
    let (target_name, target) = project
        .targets
        .get_index(node.target)
        .expect("a task's target is one of its project's");
    let mut json = String::from(r#"{"id":"#);
    push_string(&mut json, &node.id);
    json.push_str(r#","target":{"project":"#);
    push_string(&mut json, project_name);
    json.push_str(r#","target":"#);
    push_string(&mut json, target_name);
    if let Some(configuration) = &node.configuration {
        json.push_str(r#","configuration":"#);
        push_string(&mut json, configuration);
    }
    json.push_str(r#"},"projectRoot":"#);
    push_string(&mut json, &project.root);
    json.push_str(r#","overrides":"#);
    json.push_str(&finished.overrides.stringify());
    json.push_str(r#","outputs":["#);
    push_joined(
        &mut json,
        finished.outputs.iter(),
        |json, output| match output {
            JsValue::String(output) => push_string(json, output),
            other => json.push_str(&other.stringify()),
        },
    );
    json.push_str(&format!(
        r#"],"cache":{},"parallelism":{},"continuous":{}"#,
        target.cache.unwrap_or(false),
        target.parallelism.unwrap_or(true),
        node.continuous
    ));
    if let Some(ultracache) = &target.ultracache {
        json.push_str(r#","ultracache":"#);
        json.push_str(ultracache);
    }
    json.push('}');
    Ok(json)
}

fn push_edge(json: &mut String, edge: &Edge, ids: &[&str]) {
    json.push_str(r#"{"id":"#);
    push_string(json, ids[edge.to]);
    if edge.wait_for_ready {
        json.push_str(r#","waitFor":"ready""#);
    }
    if edge.inputs_off {
        json.push_str(r#","inputs":false"#);
    }
    json.push('}');
}

fn push_string(json: &mut String, s: &str) {
    write_string(s, json);
}

fn push_joined<T>(
    json: &mut String,
    items: impl Iterator<Item = T>,
    mut push: impl FnMut(&mut String, T),
) {
    for (i, item) in items.enumerate() {
        if i > 0 {
            json.push(',');
        }
        push(json, item);
    }
}

#[cfg(test)]
mod tests;
