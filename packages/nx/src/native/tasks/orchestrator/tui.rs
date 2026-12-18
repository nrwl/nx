use std::collections::HashMap;
use std::rc::Rc;

use futures::FutureExt;
use napi_derive::napi;

use super::host::{Host, HostCalls, StatusUpdate};
use super::life_cycle::{Hook, LifeCycle, Printed, TasksEnded, heard};
use crate::native::tasks::running_tasks_service::TaskReadiness;
use crate::native::tasks::types::{Task, TaskGraph, TaskResult as LifeCycleTaskResult};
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

/// The TUI, as one of the orchestrator's life cycles
pub(super) struct TuiLifeCycle {
    pub app: AppLifeCycle,
    /// For the exit summary, which JS formats
    pub host: Rc<dyn Host>,
}

impl TuiLifeCycle {
    fn print(&self, outputs: &[Printed]) {
        for o in outputs {
            self.app.print_task_terminal_output_from_rust(
                o.task_id.to_string(),
                o.terminal_output.to_string(),
            );
        }
    }
}

impl LifeCycle for TuiLifeCycle {
    fn start_command(&self, total: usize, _discrete: usize) -> Hook<'_> {
        self.app.start_command_from_rust(Some(total as u32));
        heard()
    }

    fn command_failed(&self) {
        self.app.end_command_from_rust(None);
    }

    fn end_command<'a>(
        &'a self,
        _batch_logs: &'a [(String, String)],
        _ended: &'a mut Option<crate::native::tasks::life_cycles::CommandEnd>,
    ) -> Hook<'a> {
        async move {
            let summary = HostCalls(&*self.host).exit_summary().await;
            self.app.end_command_from_rust(summary);
            Ok(())
        }
        .boxed_local()
    }

    fn start_tasks<'a>(&'a self, tasks: &'a [&'a Task], _group_id: usize, now: f64) -> Hook<'a> {
        let started = tasks.iter().map(|&t| Task {
            start_time: Some(now as i64),
            ..t.clone()
        });
        self.app.start_tasks_from_rust(started.collect());
        heard()
    }

    fn print_outputs<'a>(&'a self, outputs: &'a [Printed<'a>]) -> Hook<'a> {
        self.print(outputs);
        heard()
    }

    fn end_tasks<'a>(&'a self, ended: &'a TasksEnded<'a>) -> Hook<'a> {
        self.print(ended.shown);
        if !ended.ended.is_empty() {
            let results = ended.ended.iter().map(|e| LifeCycleTaskResult {
                task: Task {
                    start_time: e.start_time.map(|ms| ms as i64),
                    end_time: e.end_time.map(|ms| ms as i64),
                    ..e.task.clone()
                },
                status: e.status.as_str().to_string(),
                code: e.code,
                terminal_output: e.terminal_output.map(str::to_string),
            });
            self.app.end_tasks_from_rust(results.collect());
        }
        heard()
    }

    fn set_task_statuses<'a>(&'a self, statuses: &'a [StatusUpdate]) -> Hook<'a> {
        for update in statuses {
            if let Some(status) = update.shown() {
                self.app.set_task_status(update.task_id.clone(), status);
            }
        }
        heard()
    }

    fn set_task_readiness<'a>(&'a self, task_id: &'a str, status: TaskReadiness) -> Hook<'a> {
        self.app.set_task_readiness(task_id.to_string(), status);
        heard()
    }

    fn set_estimated_task_timings<'a>(&'a self, timings: &'a HashMap<String, f64>) -> Hook<'a> {
        let timings = timings.iter().map(|(id, &ms)| (id.clone(), ms as i64));
        let _ = self.app.set_estimated_task_timings(timings.collect());
        heard()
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
