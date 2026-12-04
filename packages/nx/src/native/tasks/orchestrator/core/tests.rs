use std::cell::RefCell;
use std::rc::Rc;
use std::sync::Arc;
use std::time::Duration;

use futures::FutureExt;
use futures::future::LocalBoxFuture;
use serde_json::{Value, json};

use super::super::graph::{IndexedTaskGraph, OrchestratorTask, OrchestratorTaskGraph};
use super::super::host::Host;
use super::{Orchestrator, OrchestratorConfig, TaskStatic};
use crate::native::tasks::types::TaskGraphEdge;

/// Answers as `NativeTaskOrchestrator` does for plain run-commands tasks, and
/// logs each call as `<kind> <task ids>`
struct FakeHost {
    log: RefCell<Vec<String>>,
    post_run_delay: Duration,
}

/// Tasks named `slow*` take a while; the rest exit at once
fn plan(id: &str) -> Value {
    let command = if id.starts_with("slow") {
        "sleep 0.5"
    } else {
        "true"
    };
    json!({
        "commands": [command],
        "headers": [""],
        "cwd": std::env::temp_dir(),
        "env": { "PATH": "/usr/bin:/bin" },
        "streamOutput": false,
        "parallel": false,
    })
}

fn task_ids(payload: &Value) -> Vec<String> {
    let as_ids = |v: &Value| v.as_str().map(String::from);
    if let Some(ids) = payload.get("taskIds").and_then(Value::as_array) {
        return ids.iter().filter_map(as_ids).collect();
    }
    if let Some(id) = payload.get("taskId").and_then(as_ids) {
        return vec![id];
    }
    payload
        .get("results")
        .and_then(Value::as_array)
        .map(|results| {
            results
                .iter()
                .filter_map(|r| r.get("taskId").and_then(as_ids))
                .collect()
        })
        .unwrap_or_default()
}

impl Host for FakeHost {
    fn call(
        &self,
        kind: &'static str,
        payload: Value,
    ) -> LocalBoxFuture<'_, anyhow::Result<Value>> {
        async move {
            let ids = task_ids(&payload);
            self.log
                .borrow_mut()
                .push(format!("{kind} {}", ids.join(",")));
            let each = |value: &dyn Fn(&str) -> Value| {
                Value::Object(ids.iter().map(|id| (id.clone(), value(id))).collect())
            };
            Ok(match kind {
                "init" => json!({ "estimatedTaskTimings": {}, "projectDependencies": {} }),
                "processTasks" => each(&|id| json!({ "hash": format!("h-{id}") })),
                "planTasks" => each(&plan),
                "runTask" => json!({ "plan": plan(&ids[0]) }),
                "postRunSteps" => {
                    tokio::time::sleep(self.post_run_delay).await;
                    self.log
                        .borrow_mut()
                        .push(format!("postRunSteps-done {}", ids.join(",")));
                    Value::Null
                }
                _ => Value::Null,
            })
        }
        .boxed_local()
    }
}

/// Runs `(task, dependencies)` and returns the host calls in order
fn run(
    tasks: &[(&str, &[&str])],
    parallel: usize,
    bail: bool,
    post_run_delay: Duration,
) -> Vec<String> {
    let ids: Vec<&str> = tasks.iter().map(|(id, _)| *id).collect();
    let edges = |deps: &[&str]| -> Vec<TaskGraphEdge> {
        deps.iter()
            .map(|d| TaskGraphEdge {
                id: d.to_string(),
                wait_for: None,
                inputs: None,
            })
            .collect()
    };
    let graph = IndexedTaskGraph::new(OrchestratorTaskGraph {
        tasks: ids
            .iter()
            .map(|id| OrchestratorTask {
                id: id.to_string(),
                project: id.to_string(),
                target: "t".into(),
                continuous: false,
                parallelism: true,
                cache: false,
            })
            .collect(),
        roots: tasks
            .iter()
            .filter(|(_, deps)| deps.is_empty())
            .map(|(id, _)| id.to_string())
            .collect(),
        dependencies: tasks.iter().map(|(_, deps)| edges(deps)).collect(),
        continuous_dependencies: ids.iter().map(|_| vec![]).collect(),
    })
    .unwrap();
    let statics = ids
        .iter()
        .map(|id| TaskStatic {
            executor_name: Ok(Some("nx:run-commands".into())),
            batch_info: Ok((false, false)),
            has_ready_when_config: false,
            has_outputs: false,
            overrides_hash: String::new(),
            hash: Some(format!("h-{id}")),
        })
        .collect();
    let host = Rc::new(FakeHost {
        log: RefCell::new(vec![]),
        post_run_delay,
    });
    let config = OrchestratorConfig {
        parallel,
        bail,
        ..Default::default()
    };
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .enable_io()
        .build()
        .unwrap();
    let local = tokio::task::LocalSet::new();
    let o = Orchestrator::new(
        Rc::clone(&host) as Rc<dyn Host>,
        Arc::new(graph),
        config,
        statics,
        None,
        None,
        None,
    );
    local.block_on(&runtime, async {
        o.init().await.unwrap();
        tokio::time::timeout(Duration::from_secs(10), o.run_loops(parallel, 0))
            .await
            .expect("the run finishes")
            .unwrap();
    });
    host.log.take()
}

fn position(log: &[String], line: &str) -> usize {
    log.iter()
        .position(|l| l == line)
        .unwrap_or_else(|| panic!("no \"{line}\" in {log:#?}"))
}

/// Where the task's process was started from: `runTask`, or a plan and `startTasks`
fn started(log: &[String], id: &str) -> usize {
    log.iter()
        .position(|l| *l == format!("runTask {id}") || *l == format!("startTasks {id}"))
        .unwrap_or_else(|| panic!("{id} never started in {log:#?}"))
}

const NONE: &[&str] = &[];
const POST_RUN: Duration = Duration::from_millis(200);

#[test]
fn a_finished_task_frees_its_slot_before_its_post_run_steps_settle() {
    let log = run(&[("a", NONE), ("b", NONE), ("c", NONE)], 2, false, POST_RUN);
    let first_done =
        position(&log, "postRunSteps-done a").min(position(&log, "postRunSteps-done b"));
    assert!(started(&log, "c") < first_done, "{log:#?}");
}

#[test]
fn a_task_keeps_its_slot_until_its_post_run_steps_settle_at_parallel_1() {
    let log = run(&[("a", NONE), ("b", NONE)], 1, false, POST_RUN);
    assert!(
        position(&log, "postRunSteps-done a") < started(&log, "b"),
        "{log:#?}"
    );
}

#[test]
fn with_bail_a_task_keeps_its_slot_until_its_post_run_steps_settle() {
    let log = run(&[("a", NONE), ("b", NONE), ("c", NONE)], 2, true, POST_RUN);
    let first_done =
        position(&log, "postRunSteps-done a").min(position(&log, "postRunSteps-done b"));
    assert!(first_done < started(&log, "c"), "{log:#?}");
}

#[test]
fn a_task_with_dependents_hands_its_slot_to_the_one_it_unblocks() {
    // a unblocks d, which ranks above x for having a dependent of its own
    let log = run(
        &[
            ("a", NONE),
            ("slow", NONE),
            ("x", NONE),
            ("d", &["a"]),
            ("e", &["d"]),
        ],
        2,
        false,
        POST_RUN,
    );
    assert!(started(&log, "d") < started(&log, "x"), "{log:#?}");
}

#[test]
fn queued_tasks_spawn_from_plans_fetched_ahead() {
    let log = run(
        &[("a", NONE), ("b", NONE), ("c", NONE)],
        1,
        false,
        Duration::ZERO,
    );
    let run_tasks: Vec<&String> = log.iter().filter(|l| l.starts_with("runTask")).collect();
    // The first task is dispatched before any plan, and the last one runs
    // through `runTask` to get a pseudo terminal
    assert_eq!(run_tasks, ["runTask a", "runTask c"], "{log:#?}");
    position(&log, "planTasks b,c");
    assert!(
        started(&log, "b") < position(&log, "postRunSteps b"),
        "{log:#?}"
    );
}
