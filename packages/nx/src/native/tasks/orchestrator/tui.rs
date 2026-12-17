use std::collections::HashMap;

use napi_derive::napi;

use crate::native::tasks::types::TaskGraph;
use crate::native::tui::lifecycle::{AppLifeCycle, RunMode, TuiCliArgs, TuiConfig};

/// What the native orchestrator needs to make the run's TUI
#[napi(object)]
pub struct TuiOptions {
    pub project_names: Vec<String>,
    /// `nxArgs`
    pub cli_args: TuiCliArgs,
    /// nx.json's `tui`
    pub config: TuiConfig,
    /// `isNxCloudUsed(nxJson)`
    pub cloud: bool,
}

/// The run's TUI, over the run's own task graph
pub(super) fn create(
    options: TuiOptions,
    graph: TaskGraph,
    initiating_task_ids: Vec<String>,
    run_one: bool,
    ready_dependencies: HashMap<String, Vec<String>>,
    workspace_root: String,
) -> AppLifeCycle {
    let targets = options.cli_args.targets.clone().unwrap_or_default();
    let (pinned, title) = header(
        &graph,
        &initiating_task_ids,
        run_one,
        &options.project_names,
        &targets,
    );
    AppLifeCycle::new(
        graph.tasks.values().cloned().collect(),
        initiating_task_ids,
        if run_one {
            RunMode::RunOne
        } else {
            RunMode::RunMany
        },
        pinned,
        options.cli_args,
        options.config,
        title,
        workspace_root,
        graph,
        ready_dependencies,
        Some(options.cloud),
    )
}

/// The pinned tasks and the title: run-one pins its task and the first
/// continuous task it depends on
fn header(
    graph: &TaskGraph,
    initiating_task_ids: &[String],
    run_one: bool,
    project_names: &[String],
    targets: &[String],
) -> (Vec<String>, String) {
    let count = graph.tasks.len();
    let others = |main: usize| match count.saturating_sub(main) {
        0 => String::new(),
        1 => ", and 1 other they depend on".into(),
        n => format!(", and {n} others they depend on"),
    };
    match initiating_task_ids.first().filter(|_| run_one) {
        Some(main) => {
            let mut pinned = vec![main.clone()];
            if let Some(dependency) = graph
                .continuous_dependencies
                .get(main)
                .and_then(|deps| deps.first())
            {
                pinned.push(dependency.id.clone());
            }
            let target = main.split(':').nth(1).unwrap_or_default();
            (pinned, format!("1 {target} task{}", others(1)))
        }
        None => {
            let main = project_names.len();
            let noun = if main == 1 { "task" } else { "tasks" };
            let title = format!("{main} {} {noun}{}", targets.join(", "), others(main));
            (vec![], title)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::native::tasks::types::{Task, TaskGraphEdge, TaskTarget};

    fn graph(ids: &[&str], continuous: &[(&str, &str)]) -> TaskGraph {
        TaskGraph {
            roots: vec![],
            tasks: ids
                .iter()
                .map(|id| {
                    let mut parts = id.split(':');
                    let task = Task {
                        id: id.to_string(),
                        target: TaskTarget {
                            project: parts.next().unwrap().into(),
                            target: parts.next().unwrap().into(),
                            configuration: None,
                        },
                        ..Default::default()
                    };
                    (id.to_string(), task)
                })
                .collect(),
            dependencies: HashMap::new(),
            continuous_dependencies: continuous
                .iter()
                .map(|(from, to)| {
                    let edge = TaskGraphEdge {
                        id: to.to_string(),
                        wait_for: None,
                        inputs: None,
                    };
                    (from.to_string(), vec![edge])
                })
                .collect(),
        }
    }

    fn ids(ids: &[&str]) -> Vec<String> {
        ids.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn run_one_pins_its_task_and_its_first_continuous_dependency() {
        let g = graph(
            &["app:serve", "api:serve", "lib:build"],
            &[("app:serve", "api:serve")],
        );
        let (pinned, title) = header(&g, &ids(&["app:serve"]), true, &[], &[]);
        assert_eq!(pinned, ids(&["app:serve", "api:serve"]));
        assert_eq!(title, "1 serve task, and 2 others they depend on");
        let g = graph(&["app:build:production"], &[]);
        let (pinned, title) = header(&g, &ids(&["app:build:production"]), true, &[], &[]);
        assert_eq!(pinned, ids(&["app:build:production"]));
        assert_eq!(title, "1 build task");
    }

    #[test]
    fn run_many_counts_the_named_projects_and_the_rest() {
        let g = graph(&["a:build", "b:build", "c:build"], &[]);
        let names = ids(&["a", "b"]);
        let targets = ids(&["build", "test"]);
        let (pinned, title) = header(&g, &[], false, &names, &targets);
        assert!(pinned.is_empty());
        assert_eq!(title, "2 build, test tasks, and 1 other they depend on");
        let (_, title) = header(&g, &[], false, &ids(&["a"]), &ids(&["build"]));
        assert_eq!(title, "1 build task, and 2 others they depend on");
    }
}
