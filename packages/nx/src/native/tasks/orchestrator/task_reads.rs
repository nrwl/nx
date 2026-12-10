//! What the orchestrator reads of a task's target and overrides, as JS did

use std::path::{Component, Path};

use nx_js_value::JsValue;

use crate::native::project_graph::types::{ProjectGraph, Target};
use crate::native::tasks::types::Task;

/// A task's overrides as JS sends them, with its target in the graph
pub(super) struct TaskReads<'a> {
    task: &'a Task,
    target: Option<&'a Target>,
    project_root: Option<&'a str>,
    /// `JSON.stringify(task.overrides)`, unless it threw
    overrides: Option<&'a str>,
    /// JSON carries the overrides and the target's options exactly
    exact: bool,
}

impl<'a> TaskReads<'a> {
    pub fn new(
        graph: &'a ProjectGraph,
        task: &'a Task,
        overrides: Option<&'a str>,
        lossy: bool,
    ) -> Self {
        let target = graph.target_of(task).ok().flatten();
        Self {
            task,
            target,
            project_root: graph
                .nodes
                .get(&task.target.project)
                .map(|p| p.root.as_str()),
            overrides,
            exact: !lossy,
        }
    }

    fn executor(&self) -> Option<&'a str> {
        self.target.and_then(|t| t.executor.as_deref())
    }

    /// `longRunningTask`'s read of `overrides.watch`
    pub fn watch(&self) -> bool {
        #[derive(serde::Deserialize)]
        struct Watch {
            watch: Option<JsValue>,
        }
        let watch = self
            .overrides
            .and_then(|o| serde_json::from_str::<Watch>(o).ok());
        watch
            .and_then(|w| w.watch)
            .is_some_and(|w| w.truthy() && w.as_str() != Some("false"))
    }

    /// The executor message `run-executor.js` waits for, without the task
    /// graph; none for a task that runs nothing
    pub fn fork_message(&self, verbose: bool) -> Option<String> {
        if matches!(self.executor(), None | Some("nx:noop")) {
            return None;
        }
        let target = &self.task.target;
        let mut description = format!(
            r#"{{"project":{},"target":{}"#,
            json_string(&target.project),
            json_string(&target.target)
        );
        if let Some(configuration) = &target.configuration {
            description += &format!(r#","configuration":{}"#, json_string(configuration));
        }
        Some(format!(
            r#"{{"targetDescription":{description}}},"overrides":{},"isVerbose":{verbose}}}"#,
            self.overrides?
        ))
    }

    /// The options `runTask` combines for a run-commands task, when JSON
    /// carries them exactly
    pub fn run_commands_options(&self) -> Option<String> {
        if self.executor() != Some("nx:run-commands") {
            return None;
        }
        let configuration = self.configuration();
        self.task_json(configuration).map(|json| json + "}")
    }

    /// What `getReadyWhenInputs` reads, with its schema by index
    pub fn ready_when_inputs(
        &self,
        schema: Option<u32>,
        cwd: &Path,
        workspace_root: &Path,
    ) -> Option<String> {
        let target = self.target?;
        let configuration = self.configuration().or(Some(""));
        let json = self.task_json(configuration)?;
        // `relative(task.projectRoot ?? workspaceRoot, process.cwd())`
        let from = match &self.task.project_root {
            Some(root) => cwd.join(root),
            None => workspace_root.to_owned(),
        };
        Some(format!(
            r#"{json},"runCommands":{},"schema":{},"projectRoot":{},"projectName":{},"relativeCwd":{}}}"#,
            target.executor.as_deref() == Some("nx:run-commands"),
            schema?,
            json_string(self.project_root?),
            json_string(&self.task.target.project),
            json_string(&js_relative(&from, cwd)),
        ))
    }

    /// `task.target.configuration ?? defaultConfiguration`
    fn configuration(&self) -> Option<&'a str> {
        let configuration = self.task.target.configuration.as_deref();
        configuration.or(self.target?.default_configuration.as_deref())
    }

    /// The overrides and the target's options, without the closing brace
    fn task_json(&self, configuration: Option<&str>) -> Option<String> {
        if !self.exact {
            return None;
        }
        let mut json = format!(r#"{{"overrides":{}"#, self.overrides?);
        if let Some(configuration) = configuration {
            json += &format!(r#","configuration":{}"#, json_string(configuration));
        }
        let target = self.target?;
        if let Some(options) = target.options.as_deref() {
            json += &format!(r#","options":{}"#, own_options(target, options)?);
        }
        if let Some(configurations) = target.configurations.as_deref() {
            json += &format!(r#","configurations":{configurations}"#);
        }
        Some(json)
    }
}

/// `!pipeOutputCapture`: under `NX_NATIVE_COMMAND_RUNNER=false`, whether a
/// fork writes its own output. A task without a schema threw for it
pub(super) fn direct_output(
    native_command_runner: bool,
    logs_ready: bool,
    tui_enabled: bool,
    schema: Option<&JsValue>,
    stream_output_env: bool,
) -> bool {
    if native_command_runner || logs_ready || tui_enabled {
        return false;
    }
    let Some(schema) = schema else {
        return true;
    };
    let pipe = nx_js_value::is(nx_js_value::field(schema, "outputCapture"), "pipe");
    !(pipe || stream_output_env)
}

/// The transform sends a script target's options with its script content
fn own_options(target: &Target, options: &str) -> Option<String> {
    if target.executor.as_deref() != Some("nx:run-script") || !options.starts_with('[') {
        return Some(options.to_owned());
    }
    let value: JsValue = serde_json::from_str(options).ok()?;
    Some(value.as_array()?.first()?.stringify())
}

fn json_string(s: &str) -> String {
    serde_json::to_string(s).unwrap_or_default()
}

/// Node's `path.relative` between absolute paths
fn js_relative(from: &Path, to: &Path) -> String {
    fn parts(path: &Path) -> Vec<String> {
        let mut parts = Vec::new();
        for component in path.components() {
            match component {
                Component::CurDir => {}
                Component::ParentDir => {
                    parts.pop();
                }
                c => parts.push(c.as_os_str().to_string_lossy().into_owned()),
            }
        }
        parts
    }
    let same = |a: &String, b: &String| match cfg!(windows) {
        true => a.eq_ignore_ascii_case(b),
        false => a == b,
    };
    let (from, to) = (parts(from), parts(to));
    let common = from.iter().zip(&to).take_while(|(a, b)| same(a, b)).count();
    let up = std::iter::repeat_n("..".to_owned(), from.len() - common);
    up.chain(to[common..].iter().cloned())
        .collect::<Vec<_>>()
        .join(std::path::MAIN_SEPARATOR_STR)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::native::project_graph::types::Project;
    use crate::native::tasks::types::TaskTarget;

    fn graph(executor: &str, options: Option<&str>) -> ProjectGraph {
        let mut graph = ProjectGraph::default();
        let project = Project {
            root: "apps/app".into(),
            ..Default::default()
        };
        graph.nodes.insert("app".into(), project);
        let target = Target {
            executor: Some(executor.into()),
            options: options.map(Into::into),
            configurations: Some(r#"{"prod":{"a":2}}"#.into()),
            default_configuration: Some("prod".into()),
            ..Default::default()
        };
        let node = graph.nodes.get_mut("app").unwrap();
        node.targets.insert("serve".into(), target);
        graph
    }

    fn task(configuration: Option<&str>) -> Task {
        Task {
            id: "app:serve".into(),
            target: TaskTarget {
                project: "app".into(),
                target: "serve".into(),
                configuration: configuration.map(Into::into),
            },
            project_root: Some("apps/app".into()),
            ..Default::default()
        }
    }

    #[test]
    fn sends_what_run_commands_merges_with_the_default_configuration() {
        let graph = graph("nx:run-commands", Some(r#"{"b":1,"a":1}"#));
        let task = task(None);
        let reads = TaskReads::new(&graph, &task, Some(r#"{"z":1,"y":2}"#), false);
        assert_eq!(
            reads.run_commands_options().unwrap(),
            r#"{"overrides":{"z":1,"y":2},"configuration":"prod","options":{"b":1,"a":1},"configurations":{"prod":{"a":2}}}"#
        );
        // Nothing JSON would not carry exactly
        let lossy = TaskReads::new(&graph, &task, Some("{}"), true);
        assert_eq!(lossy.run_commands_options(), None);
        let other = super::tests::graph("nx:run-script", None);
        let reads = TaskReads::new(&other, &task, Some("{}"), false);
        assert_eq!(reads.run_commands_options(), None);
    }

    #[test]
    fn sends_ready_when_inputs_with_a_script_target_s_own_options() {
        let graph = graph("nx:run-script", Some(r#"[{"script":"dev"},"vite"]"#));
        let task = task(Some("dev"));
        let reads = TaskReads::new(&graph, &task, Some("{}"), false);
        let cwd = Path::new("/ws/apps");
        let inputs: serde_json::Value =
            serde_json::from_str(&reads.ready_when_inputs(Some(1), cwd, cwd).unwrap()).unwrap();
        assert_eq!(
            inputs,
            serde_json::json!({
                "overrides": {}, "configuration": "dev", "options": { "script": "dev" },
                "configurations": { "prod": { "a": 2 } }, "runCommands": false,
                "schema": 1, "projectRoot": "apps/app", "projectName": "app",
                "relativeCwd": format!("..{}..", std::path::MAIN_SEPARATOR),
            })
        );
        assert_eq!(reads.ready_when_inputs(None, cwd, cwd), None);
    }

    #[test]
    fn forks_with_the_overrides_js_sends() {
        let graph = graph("nx:run-commands", None);
        let task = task(Some("dev"));
        let reads = TaskReads::new(&graph, &task, Some(r#"{"watch":"false"}"#), true);
        assert_eq!(
            reads.fork_message(true).unwrap(),
            r#"{"targetDescription":{"project":"app","target":"serve","configuration":"dev"},"overrides":{"watch":"false"},"isVerbose":true}"#
        );
        assert!(!reads.watch());
        let noop = super::tests::graph("nx:noop", None);
        assert_eq!(
            TaskReads::new(&noop, &task, Some("{}"), false).fork_message(false),
            None
        );
    }

    #[test]
    fn reads_the_watch_override_as_long_running_task_does() {
        let graph = graph("nx:run-commands", None);
        let task = task(None);
        let watch = |o: &str| TaskReads::new(&graph, &task, Some(o), false).watch();
        assert!(
            watch(r#"{"watch":true}"#) && watch(r#"{"watch":"true"}"#) && watch(r#"{"watch":1}"#)
        );
        assert!(!watch(r#"{"watch":false}"#) && !watch(r#"{"watch":""}"#) && !watch("{}"));
    }

    #[test]
    fn writes_its_own_output_only_under_the_legacy_runner() {
        let pipe = serde_json::from_str::<JsValue>(r#"{"outputCapture":"pipe"}"#).unwrap();
        let direct = serde_json::from_str::<JsValue>("{}").unwrap();
        assert!(!direct_output(true, false, false, Some(&direct), false));
        assert!(direct_output(false, false, false, Some(&direct), false));
        assert!(direct_output(false, false, false, None, true));
        assert!(!direct_output(false, false, false, Some(&pipe), false));
        assert!(!direct_output(false, false, false, Some(&direct), true));
        assert!(!direct_output(false, true, false, Some(&direct), false));
        assert!(!direct_output(false, false, true, Some(&direct), false));
    }

    #[test]
    fn reads_paths_as_node_s_relative() {
        let rel = |a: &str, b: &str| js_relative(Path::new(a), Path::new(b));
        let sep = std::path::MAIN_SEPARATOR_STR;
        assert_eq!(rel("/ws/apps/a", "/ws"), format!("..{sep}.."));
        assert_eq!(rel("/ws", "/ws/apps/a"), format!("apps{sep}a"));
        assert_eq!(
            rel("/ws/./apps/../libs", "/ws/apps"),
            format!("..{sep}apps")
        );
        assert_eq!(rel("/ws", "/ws"), "");
    }
}
