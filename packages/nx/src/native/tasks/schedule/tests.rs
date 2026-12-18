use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::sync::Arc;

use super::{BatchExecutorInfo, BatchMode, ScheduleOracle, TasksSchedule};
use crate::native::project_graph::hashing::HashingProjectGraph;
use crate::native::project_graph::utils::count_dependents;
use crate::native::tasks::graph::{IndexedTaskGraph, TaskIdx};
use crate::native::tasks::running_tasks_service::TaskReadiness;
use crate::native::tasks::task_history::test_history;
use crate::native::tasks::types::{Task, TaskGraphEdge, TaskTarget};

const BUILD: &str = "awesome-executors:build";

fn env_batch_off() -> BatchMode {
    BatchMode {
        env_disabled: true,
        ..Default::default()
    }
}

fn env_batch_on() -> BatchMode {
    BatchMode {
        env_enabled: true,
        ..Default::default()
    }
}

fn option_batch(option: Option<bool>) -> BatchMode {
    BatchMode {
        option,
        ..Default::default()
    }
}

fn edge(id: &str, wait_for: Option<&str>) -> TaskGraphEdge {
    TaskGraphEdge {
        id: id.to_string(),
        wait_for: wait_for.map(str::to_string),
        inputs: None,
    }
}

/// A task graph plus what the workspace answers about it
struct Fixture {
    tasks: Vec<Task>,
    deps: HashMap<String, Vec<TaskGraphEdge>>,
    continuous_deps: HashMap<String, Vec<TaskGraphEdge>>,
    roots: Vec<String>,
    executors: HashMap<String, String>,
    ready_when: HashSet<String>,
    /// (has batch implementation, prefer batch) for executors not listed below
    default_batch_info: (bool, bool),
    batch_info: HashMap<String, (bool, bool)>,
    project_deps: Vec<(String, String)>,
    timings: HashMap<String, f64>,
    batch_mode: BatchMode,
}

impl Fixture {
    fn new() -> Self {
        Self {
            tasks: vec![],
            deps: HashMap::new(),
            continuous_deps: HashMap::new(),
            roots: vec![],
            executors: HashMap::new(),
            ready_when: HashSet::new(),
            default_batch_info: (true, false),
            batch_info: HashMap::new(),
            project_deps: vec![],
            timings: HashMap::new(),
            batch_mode: BatchMode::default(),
        }
    }

    fn add(mut self, id: &str, executor: &str, parallelism: bool, continuous: bool) -> Self {
        let (project, target) = id.split_once(':').unwrap();
        self.tasks.push(Task {
            id: id.to_string(),
            target: TaskTarget {
                project: project.to_string(),
                target: target.to_string(),
                configuration: None,
            },
            overrides: serde_json::json!({}),
            parallelism: Some(parallelism),
            continuous: Some(continuous),
            ..Default::default()
        });
        self.executors.insert(id.to_string(), executor.to_string());
        self
    }

    fn task(self, id: &str, executor: &str) -> Self {
        self.add(id, executor, true, false)
    }

    fn serial_task(self, id: &str, executor: &str) -> Self {
        self.add(id, executor, false, false)
    }

    fn continuous_task(self, id: &str, executor: &str) -> Self {
        self.add(id, executor, true, true)
    }

    fn dep(mut self, task: &str, on: &str) -> Self {
        self.deps
            .entry(task.to_string())
            .or_default()
            .push(edge(on, None));
        self
    }

    fn continuous_dep(mut self, task: &str, on: &str, wait_for: Option<&str>) -> Self {
        self.continuous_deps
            .entry(task.to_string())
            .or_default()
            .push(edge(on, wait_for));
        self
    }

    fn roots(mut self, roots: &[&str]) -> Self {
        self.roots = roots.iter().map(|r| r.to_string()).collect();
        self
    }

    /// The task's target declares `readyWhen`
    fn ready_when(mut self, id: &str) -> Self {
        self.ready_when.insert(id.to_string());
        self
    }

    fn default_batch_info(mut self, has_batch_implementation: bool, prefer_batch: bool) -> Self {
        self.default_batch_info = (has_batch_implementation, prefer_batch);
        self
    }

    fn batch_info(mut self, executor: &str, has: bool, prefer: bool) -> Self {
        self.batch_info.insert(executor.to_string(), (has, prefer));
        self
    }

    fn project_dep(mut self, source: &str, target: &str) -> Self {
        self.project_deps
            .push((source.to_string(), target.to_string()));
        self
    }

    fn timings(mut self, timings: &[(&str, f64)]) -> Self {
        self.timings = timings.iter().map(|(id, t)| (id.to_string(), *t)).collect();
        self
    }

    fn batch_mode(mut self, batch_mode: BatchMode) -> Self {
        self.batch_mode = batch_mode;
        self
    }

    fn task_by_id(&self, id: &str) -> &Task {
        self.tasks.iter().find(|t| t.id == id).unwrap()
    }

    fn has_ready_when_config(&self, id: &str) -> bool {
        self.task_by_id(id).is_continuous() && self.ready_when.contains(id)
    }

    /// `getReadyDependencies`: ready edges to producers with a probe
    fn probed_producers(&self) -> HashMap<String, Vec<String>> {
        let mut probed = HashMap::new();
        for task in &self.tasks {
            let producers: Vec<String> = self
                .continuous_deps
                .get(&task.id)
                .into_iter()
                .flatten()
                .filter(|e| e.wait_for.as_deref() == Some("ready"))
                .filter(|e| self.has_ready_when_config(&e.id))
                .map(|e| e.id.clone())
                .collect();
            if !producers.is_empty() {
                probed.insert(task.id.clone(), producers);
            }
        }
        probed
    }

    fn project_dependencies(&self) -> HashMap<String, f64> {
        let mut graph = HashingProjectGraph::default();
        let projects = self.tasks.iter().map(|t| t.target.project.as_str());
        let edges = self
            .project_deps
            .iter()
            .flat_map(|(s, t)| [s.as_str(), t.as_str()]);
        for project in projects.clone().chain(edges) {
            graph.nodes.entry(project.to_string()).or_default();
        }
        for (source, target) in &self.project_deps {
            graph
                .dependencies
                .entry(source.clone())
                .or_default()
                .push(target.clone());
        }
        count_dependents(&graph, projects)
    }

    fn build(self) -> Harness {
        let ids: Vec<String> = self.tasks.iter().map(|t| t.id.clone()).collect();
        let deps = ids
            .iter()
            .map(|id| self.deps.get(id).cloned().unwrap_or_default())
            .collect();
        let continuous_deps = ids
            .iter()
            .map(|id| self.continuous_deps.get(id).cloned().unwrap_or_default())
            .collect();
        let graph = IndexedTaskGraph::from_parts(
            self.tasks.clone(),
            self.roots.clone(),
            deps,
            continuous_deps,
        )
        .unwrap();
        self.harness(graph, HashMap::new())
    }

    /// An agent worker's schedule: `ids` alone with no edges, probed
    /// producers read from this full graph
    fn build_worker(self, ids: &[&str], readiness: Option<TaskReadiness>) -> Harness {
        let tasks: Vec<Task> = ids.iter().map(|id| self.task_by_id(id).clone()).collect();
        let roots = ids.iter().map(|id| id.to_string()).collect();
        let graph = IndexedTaskGraph::from_parts(
            tasks,
            roots,
            vec![vec![]; ids.len()],
            vec![vec![]; ids.len()],
        )
        .unwrap();
        let elsewhere = self
            .probed_producers()
            .into_values()
            .flatten()
            .filter(|p| graph.idx(p).is_none())
            .filter_map(|p| readiness.map(|r| (p, r)))
            .collect();
        self.harness(graph, elsewhere)
    }

    fn harness(
        self,
        graph: IndexedTaskGraph,
        readiness_elsewhere: HashMap<String, TaskReadiness>,
    ) -> Harness {
        let project_dependencies = self.project_dependencies();
        let probed = self.probed_producers();
        let timings: Vec<(&str, f64)> = self
            .timings
            .iter()
            .map(|(id, t)| (id.as_str(), *t))
            .collect();
        let mut schedule = TasksSchedule::new(Arc::new(graph), probed, test_history(&timings));
        schedule.init(project_dependencies).unwrap();
        let ready_when = self
            .tasks
            .iter()
            .filter(|t| self.has_ready_when_config(&t.id))
            .map(|t| t.id.clone())
            .collect();
        Harness {
            schedule,
            batch_mode: self.batch_mode,
            oracle: TestOracle {
                executors: self.executors,
                ready_when,
                default_batch_info: self.default_batch_info,
                batch_info: self.batch_info,
                readiness_elsewhere,
                holds: vec![],
                outside_holds: vec![],
            },
        }
    }
}

struct TestOracle {
    executors: HashMap<String, String>,
    ready_when: HashSet<String>,
    default_batch_info: (bool, bool),
    batch_info: HashMap<String, (bool, bool)>,
    readiness_elsewhere: HashMap<String, TaskReadiness>,
    holds: Vec<String>,
    outside_holds: Vec<String>,
}

impl ScheduleOracle for TestOracle {
    fn executor_name(&mut self, task: &Task) -> anyhow::Result<Option<String>> {
        Ok(self.executors.get(&task.id).cloned())
    }

    fn batch_executor_info(&mut self, task: &Task) -> anyhow::Result<BatchExecutorInfo> {
        let (has_batch_implementation, prefer_batch) = self
            .executors
            .get(&task.id)
            .and_then(|e| self.batch_info.get(e))
            .copied()
            .unwrap_or(self.default_batch_info);
        Ok(BatchExecutorInfo {
            has_batch_implementation,
            prefer_batch,
        })
    }

    fn has_ready_when_config(&mut self, task: &Task) -> anyhow::Result<bool> {
        Ok(self.ready_when.contains(&task.id))
    }

    fn readiness_elsewhere(&mut self, producer_id: &str) -> anyhow::Result<Option<TaskReadiness>> {
        Ok(self.readiness_elsewhere.get(producer_id).copied())
    }

    fn on_readiness_hold(&mut self, producer_id: &str) -> anyhow::Result<()> {
        self.holds.push(producer_id.to_string());
        Ok(())
    }

    fn on_outside_hold(&mut self, producer_id: &str) -> anyhow::Result<()> {
        self.outside_holds.push(producer_id.to_string());
        Ok(())
    }
}

/// A batch's task graph, compared as `toEqual` compares it
#[derive(Debug, PartialEq)]
struct BatchGraph {
    tasks: BTreeSet<String>,
    dependencies: BTreeMap<String, Vec<String>>,
    continuous_dependencies: BTreeMap<String, Vec<String>>,
    roots: Vec<String>,
}

#[derive(Debug)]
struct Batch {
    id: String,
    executor_name: String,
    graph: BatchGraph,
}

impl Batch {
    fn has(&self, id: &str) -> bool {
        self.graph.tasks.contains(id)
    }
}

/// `removeTasksFromTaskGraph`'s result for a graph with no continuous edges
fn expected_graph(deps: &[(&str, &[&str])], roots: &[&str]) -> BatchGraph {
    BatchGraph {
        tasks: deps.iter().map(|(id, _)| id.to_string()).collect(),
        dependencies: deps
            .iter()
            .map(|(id, d)| (id.to_string(), d.iter().map(|s| s.to_string()).collect()))
            .collect(),
        continuous_dependencies: deps
            .iter()
            .map(|(id, _)| (id.to_string(), vec![]))
            .collect(),
        roots: roots.iter().map(|r| r.to_string()).collect(),
    }
}

struct Harness {
    schedule: TasksSchedule,
    oracle: TestOracle,
    batch_mode: BatchMode,
}

impl Harness {
    fn schedule_next_tasks(&mut self) {
        self.schedule
            .schedule_next_tasks(self.batch_mode, &mut self.oracle)
            .unwrap();
    }

    fn idx(&self, id: &str) -> TaskIdx {
        self.schedule.graph().idx(id).unwrap()
    }

    fn id(&self, idx: TaskIdx) -> String {
        self.schedule.graph().id(idx).to_string()
    }

    fn next_task(&mut self) -> Option<String> {
        self.schedule.next_task(None).map(|i| self.id(i))
    }

    fn next_task_where(&mut self, filter: impl Fn(&Task) -> bool) -> Option<String> {
        let graph = Arc::clone(self.schedule.graph());
        let keep = |idx: TaskIdx| filter(&graph[idx]);
        self.schedule.next_task(Some(&keep)).map(|i| self.id(i))
    }

    fn next_continuous_task(&mut self) -> Option<String> {
        self.next_task_where(|t| t.is_continuous())
    }

    fn next_discrete_task(&mut self) -> Option<String> {
        self.next_task_where(|t| !t.is_continuous())
    }

    fn next_batch(&mut self) -> Option<Batch> {
        let batch = self.schedule.next_batch()?;
        Some(self.to_batch(&batch))
    }

    fn to_batch(&self, batch: &crate::native::tasks::batch_graph::BatchGraph) -> Batch {
        let ids = |idxs: &[TaskIdx]| idxs.iter().map(|&i| self.id(i)).collect::<Vec<_>>();
        let edge_ids = |edges: &[TaskGraphEdge]| edges.iter().map(|e| e.id.clone()).collect();
        let tasks = ids(&batch.tasks);
        Batch {
            id: batch.id.clone(),
            executor_name: batch.executor_name.clone(),
            graph: BatchGraph {
                tasks: tasks.iter().cloned().collect(),
                dependencies: tasks
                    .iter()
                    .zip(&batch.dependencies)
                    .map(|(id, d)| (id.clone(), edge_ids(d)))
                    .collect(),
                continuous_dependencies: tasks
                    .iter()
                    .zip(&batch.continuous_dependencies)
                    .map(|(id, d)| (id.clone(), edge_ids(d)))
                    .collect(),
                roots: ids(&batch.roots),
            },
        }
    }

    fn complete(&mut self, ids: &[&str]) {
        let idxs: Vec<TaskIdx> = ids.iter().map(|id| self.idx(id)).collect();
        self.schedule.complete(&idxs);
    }

    fn has_tasks(&self) -> bool {
        self.schedule.has_tasks()
    }

    fn scheduled_task_ids(&self) -> Vec<String> {
        self.schedule
            .scheduled_tasks()
            .iter()
            .map(|&i| self.id(i))
            .collect()
    }

    fn mark_continuous_task_started(&mut self, id: &str) {
        let idx = self.idx(id);
        self.schedule.mark_continuous_task_started(idx);
    }
}

fn some(id: &str) -> Option<String> {
    Some(id.to_string())
}

#[test]
fn tasks_with_more_task_dependents_go_before_more_depended_on_projects() {
    let mut s = Fixture::new()
        .task("b:build", BUILD)
        .task("a:build", BUILD)
        .task("c:build", BUILD)
        .dep("c:build", "a:build")
        .roots(&["b:build", "a:build"])
        .project_dep("x", "b")
        .project_dep("y", "b")
        .batch_mode(env_batch_off())
        .build();
    s.schedule_next_tasks();
    assert_eq!(s.next_task(), some("a:build"));
    assert_eq!(s.next_task(), some("b:build"));
}

mod dependent_tasks {
    use super::*;

    fn fixture() -> Fixture {
        Fixture::new()
            .task("app1:build", BUILD)
            .task("app2:build", "awesome-executors:app2-build")
            .task("lib1:build", BUILD)
            .dep("app1:build", "lib1:build")
            .roots(&["lib1:build", "app2:build"])
            .project_dep("app1", "lib1")
            .project_dep("app2", "lib1")
    }

    mod without_batch_mode {
        use super::*;

        fn schedule() -> Harness {
            fixture().batch_mode(env_batch_off()).build()
        }

        #[test]
        fn should_begin_with_no_scheduled_tasks() {
            let mut s = schedule();
            assert!(s.next_batch().is_none());
            assert_eq!(s.next_task(), None);
        }

        #[test]
        fn should_schedule_root_tasks_first() {
            let mut s = schedule();
            s.schedule_next_tasks();
            assert_eq!(s.next_task(), some("lib1:build"));
            assert_eq!(s.next_task(), some("app2:build"));
        }

        #[test]
        fn should_not_schedule_any_tasks_that_still_have_uncompleted_dependencies() {
            let mut s = schedule();
            s.schedule_next_tasks();
            s.next_task();
            s.next_task();
            assert_eq!(s.next_task(), None);

            s.complete(&["app2:build"]);

            assert_eq!(s.next_task(), None);
        }

        #[test]
        fn should_continue_to_schedule_tasks_that_have_completed_dependencies() {
            let mut s = schedule();
            s.schedule_next_tasks();
            s.next_task();
            s.next_task();
            s.complete(&["lib1:build"]);

            s.schedule_next_tasks();
            assert_eq!(s.next_task(), some("app1:build"));
        }

        #[test]
        fn should_run_out_of_tasks_when_they_are_all_complete() {
            let mut s = schedule();
            s.schedule_next_tasks();
            s.next_task();
            s.next_task();
            s.complete(&["lib1:build", "app1:build", "app2:build"]);

            assert!(!s.has_tasks());
        }

        #[test]
        fn should_not_schedule_batches() {
            let mut s = schedule();
            s.schedule_next_tasks();

            assert!(s.next_task().is_some());

            assert!(s.next_batch().is_none());
        }
    }

    mod with_batch_mode {
        use super::*;

        fn schedule() -> Harness {
            fixture().batch_mode(env_batch_on()).build()
        }

        #[test]
        fn should_schedule_batches_of_tasks_by_different_executors() {
            let mut s = schedule();
            s.schedule_next_tasks();

            assert_eq!(s.next_task(), None);

            let batch = s.next_batch().unwrap();
            assert_eq!(batch.executor_name, BUILD);
            assert_eq!(batch.id, "awesome-executors:build 1");
            assert_eq!(
                batch.graph,
                expected_graph(
                    &[("app1:build", &["lib1:build"]), ("lib1:build", &[])],
                    &["lib1:build"]
                )
            );
            let batch = s.next_batch().unwrap();
            assert_eq!(batch.executor_name, "awesome-executors:app2-build");
            assert_eq!(batch.id, "awesome-executors:app2-build 1");
            assert_eq!(
                batch.graph,
                expected_graph(&[("app2:build", &[])], &["app2:build"])
            );
        }

        #[test]
        fn should_run_out_of_tasks_when_all_batches_are_done() {
            let mut s = schedule();
            s.schedule_next_tasks();
            s.next_batch();
            s.next_batch();
            s.complete(&["app1:build", "lib1:build", "app2:build"]);
            assert!(!s.has_tasks());
        }
    }
}

mod non_dependent_tasks {
    use super::*;

    fn fixture() -> Fixture {
        Fixture::new()
            .task("app1:test", "awesome-executors:test")
            .task("app2:test", "awesome-executors:app2-test")
            .task("app3:test", "awesome-executors:app2-test")
            .task("app4:test", "awesome-executors:app2-test")
            .task("lib1:test", "awesome-executors:test")
            .roots(&[
                "app1:test",
                "app2:test",
                "lib1:test",
                "app3:test",
                "app4:test",
            ])
            .project_dep("app1", "lib1")
            .project_dep("app2", "lib1")
    }

    mod without_batch_mode {
        use super::*;

        mod when_all_tasks_have_same_historical_runtime {
            use super::*;

            fn schedule() -> Harness {
                fixture()
                    .batch_mode(env_batch_off())
                    .timings(&[
                        ("app1:test", 100.0),
                        ("app2:test", 100.0),
                        ("app3:test", 100.0),
                        ("app4:test", 100.0),
                        ("lib1:test", 100.0),
                    ])
                    .build()
            }

            #[test]
            fn should_begin_with_no_scheduled_tasks() {
                let mut s = schedule();
                assert!(s.next_batch().is_none());
                assert_eq!(s.next_task(), None);
            }

            #[test]
            fn should_schedule_root_tasks_in_topological_order() {
                let mut s = schedule();
                s.schedule_next_tasks();
                assert_eq!(s.next_task(), some("lib1:test"));
                assert_eq!(s.next_task(), some("app1:test"));
                assert_eq!(s.next_task(), some("app2:test"));
                assert_eq!(s.next_task(), some("app3:test"));
                assert_eq!(s.next_task(), some("app4:test"));
            }

            #[test]
            fn should_run_out_of_tasks_when_they_are_all_complete() {
                let mut s = schedule();
                s.schedule_next_tasks();
                for _ in 0..5 {
                    s.next_task();
                }
                s.complete(&[
                    "lib1:test",
                    "app1:test",
                    "app2:test",
                    "app3:test",
                    "app4:test",
                ]);

                assert!(!s.has_tasks());
            }

            #[test]
            fn should_not_schedule_batches() {
                let mut s = schedule();
                s.schedule_next_tasks();

                assert!(s.next_task().is_some());

                assert!(s.next_batch().is_none());
            }
        }

        mod when_all_tasks_have_different_historical_runtime {
            use super::*;

            #[test]
            fn should_schedule_task_with_longer_runtime_first() {
                let mut s = fixture()
                    .batch_mode(env_batch_off())
                    .timings(&[
                        ("app1:test", 200.0),
                        ("app2:test", 300.0),
                        ("app3:test", 400.0),
                        ("app4:test", 500.0),
                        ("lib1:test", 100.0),
                    ])
                    .build();

                s.schedule_next_tasks();
                assert_eq!(s.next_task(), some("lib1:test"));
                assert_eq!(s.next_task(), some("app4:test"));
                assert_eq!(s.next_task(), some("app3:test"));
                assert_eq!(s.next_task(), some("app2:test"));
                assert_eq!(s.next_task(), some("app1:test"));
            }

            #[test]
            fn should_schedule_task_with_no_historial_runtime_first() {
                let mut s = fixture()
                    .batch_mode(env_batch_off())
                    .timings(&[
                        ("app1:test", 200.0),
                        ("app4:test", 500.0),
                        ("lib1:test", 100.0),
                    ])
                    .build();

                s.schedule_next_tasks();
                assert_eq!(s.next_task(), some("lib1:test"));
                assert_eq!(s.next_task(), some("app2:test"));
                assert_eq!(s.next_task(), some("app3:test"));
                assert_eq!(s.next_task(), some("app4:test"));
                assert_eq!(s.next_task(), some("app1:test"));
            }
        }
    }

    mod with_batch_mode {
        use super::*;

        fn schedule() -> Harness {
            fixture().batch_mode(env_batch_on()).build()
        }

        #[test]
        fn should_schedule_batches_of_tasks_by_different_executors() {
            let mut s = schedule();
            s.schedule_next_tasks();

            assert_eq!(s.next_task(), None);

            let batch = s.next_batch().unwrap();
            assert_eq!(batch.executor_name, "awesome-executors:test");
            assert_eq!(batch.id, "awesome-executors:test 1");
            assert_eq!(
                batch.graph,
                expected_graph(
                    &[("app1:test", &[]), ("lib1:test", &[])],
                    &["app1:test", "lib1:test"]
                )
            );
            let batch = s.next_batch().unwrap();
            assert_eq!(batch.executor_name, "awesome-executors:app2-test");
            assert_eq!(batch.id, "awesome-executors:app2-test 1");
            assert_eq!(
                batch.graph,
                expected_graph(
                    &[("app2:test", &[]), ("app3:test", &[]), ("app4:test", &[])],
                    &["app2:test", "app3:test", "app4:test"]
                )
            );
        }

        #[test]
        fn should_run_out_of_tasks_when_all_batches_are_done() {
            let mut s = schedule();
            s.schedule_next_tasks();
            s.next_batch();
            s.next_batch();
            s.complete(&["app1:test", "lib1:test", "app2:test"]);
            assert!(!s.has_tasks());
        }
    }
}

mod tasks_with_parallelism_false {
    use super::*;

    mod dependent_tasks {
        use super::*;

        fn fixture() -> Fixture {
            Fixture::new()
                .serial_task("app1:build", BUILD)
                .serial_task("app2:build", "awesome-executors:app2-build")
                .serial_task("lib1:build", BUILD)
                .dep("app1:build", "lib1:build")
                .roots(&["lib1:build", "app2:build"])
                .project_dep("app1", "lib1")
                .project_dep("app2", "lib1")
        }

        mod without_batch_mode {
            use super::*;

            fn schedule() -> Harness {
                fixture().batch_mode(env_batch_off()).build()
            }

            #[test]
            fn should_begin_with_no_scheduled_tasks() {
                let mut s = schedule();
                assert!(s.next_batch().is_none());
                assert_eq!(s.next_task(), None);
            }

            #[test]
            fn should_schedule_root_tasks_first() {
                let mut s = schedule();
                s.schedule_next_tasks();
                assert_eq!(s.next_task(), some("lib1:build"));
                assert_eq!(s.next_task(), None);
                s.complete(&["lib1:build"]);
                s.schedule_next_tasks();
                assert_eq!(s.next_task(), some("app1:build"));
                assert_eq!(s.next_task(), None);
                s.complete(&["app1:build"]);
                s.schedule_next_tasks();
                assert_eq!(s.next_task(), some("app2:build"));
                s.complete(&["app2:build"]);
                assert!(!s.has_tasks());
            }

            #[test]
            fn should_not_schedule_batches() {
                let mut s = schedule();
                s.schedule_next_tasks();

                assert!(s.next_task().is_some());

                assert!(s.next_batch().is_none());
            }
        }

        mod with_batch_mode {
            use super::*;

            #[test]
            fn should_not_schedule_batches_of_tasks_by_different_executors_if_task_has_parallelism_false()
             {
                let mut s = fixture().batch_mode(env_batch_on()).build();
                s.schedule_next_tasks();

                assert_eq!(s.next_task(), some("lib1:build"));

                assert!(s.next_batch().is_none());
            }
        }
    }

    mod non_dependent_tasks {
        use super::*;

        fn fixture() -> Fixture {
            Fixture::new()
                .serial_task("app1:test", "awesome-executors:test")
                .serial_task("app2:test", "awesome-executors:app2-test")
                .serial_task("lib1:test", "awesome-executors:test")
                .roots(&["app1:test", "app2:test", "lib1:test"])
                .project_dep("app1", "lib1")
                .project_dep("app2", "lib1")
        }

        mod without_batch_mode {
            use super::*;

            fn schedule() -> Harness {
                fixture().batch_mode(env_batch_off()).build()
            }

            #[test]
            fn should_begin_with_no_scheduled_tasks() {
                let mut s = schedule();
                assert!(s.next_batch().is_none());
                assert_eq!(s.next_task(), None);
            }

            #[test]
            fn should_schedule_root_tasks_in_topological_order() {
                let mut s = schedule();
                s.schedule_next_tasks();
                assert_eq!(s.next_task(), some("app1:test"));
                assert_eq!(s.next_task(), None);

                s.complete(&["app1:test"]);
                s.schedule_next_tasks();
                assert_eq!(s.next_task(), some("app2:test"));

                assert_eq!(s.next_task(), None);

                s.complete(&["app1:test"]);
                s.schedule_next_tasks();
                assert_eq!(s.next_task(), None);

                s.complete(&["app2:test"]);
                s.schedule_next_tasks();
                assert_eq!(s.next_task(), some("lib1:test"));
                s.complete(&["lib1:test"]);
                assert!(!s.has_tasks());
            }

            #[test]
            fn should_not_schedule_batches() {
                let mut s = schedule();
                s.schedule_next_tasks();

                assert!(s.next_task().is_some());

                assert!(s.next_batch().is_none());
            }
        }

        mod with_batch_mode {
            use super::*;

            #[test]
            fn should_not_schedule_batches_of_tasks_by_different_executors_if_task_have_parallelism_false()
             {
                let mut s = fixture().batch_mode(env_batch_on()).build();
                s.schedule_next_tasks();

                assert_eq!(s.next_task(), some("app1:test"));

                assert!(s.next_batch().is_none());
            }
        }
    }
}

mod prefer_batch {
    use super::*;

    fn schedule(option: Option<bool>, prefer_batch: bool) -> Harness {
        let mut s = Fixture::new()
            .task("app1:build", BUILD)
            .task("lib1:build", BUILD)
            .dep("app1:build", "lib1:build")
            .roots(&["lib1:build"])
            .project_dep("app1", "lib1")
            .default_batch_info(true, prefer_batch)
            .batch_mode(option_batch(option))
            .build();
        s.schedule_next_tasks();
        s
    }

    #[test]
    fn should_batch_tasks_when_executor_has_prefer_batch_true_and_batch_not_specified() {
        let mut s = schedule(None, true);
        let batch = s.next_batch().unwrap();
        assert_eq!(batch.executor_name, BUILD);
    }

    #[test]
    fn should_not_batch_when_batch_false_even_if_prefer_batch_is_true() {
        let mut s = schedule(Some(false), true);
        assert!(s.next_batch().is_none());
        assert!(s.next_task().is_some());
    }

    #[test]
    fn should_batch_when_batch_true_even_without_prefer_batch() {
        let mut s = schedule(Some(true), false);
        let batch = s.next_batch().unwrap();
        assert_eq!(batch.executor_name, BUILD);
    }

    #[test]
    fn should_not_batch_when_batch_not_specified_and_prefer_batch_not_set() {
        let mut s = schedule(None, false);
        assert!(s.next_batch().is_none());
        assert!(s.next_task().is_some());
    }
}

mod batch_scheduling_with_prematurely_completed_tasks {
    use super::*;

    #[test]
    fn should_not_crash_when_a_dependent_task_was_prematurely_completed_before_batch_scheduling() {
        let mut s = Fixture::new()
            .task("lib1:build", BUILD)
            .task("app1:build", BUILD)
            .task("app2:build", BUILD)
            .dep("app1:build", "lib1:build")
            .dep("app2:build", "lib1:build")
            .roots(&["lib1:build"])
            .project_dep("app1", "lib1")
            .project_dep("app2", "lib1")
            .batch_mode(env_batch_on())
            .build();
        s.complete(&["app1:build"]);

        s.schedule_next_tasks();

        let batch = s.next_batch().unwrap();
        assert!(!batch.has("app1:build"));
        assert!(batch.has("lib1:build"));
        assert!(batch.has("app2:build"));
    }
}

mod continuous_tasks_and_batches {
    use super::*;

    fn create_serve_schedule(ready_when: bool, dependent: bool) -> Harness {
        let mut f = Fixture::new()
            .continuous_task("lib:serve", BUILD)
            .roots(&["lib:serve"])
            .default_batch_info(true, true);
        if dependent {
            f = f
                .task("app:build", BUILD)
                .continuous_dep("app:build", "lib:serve", None);
        }
        if ready_when {
            f = f.ready_when("lib:serve");
        }
        let mut s = f.build();
        s.schedule_next_tasks();
        s
    }

    #[test]
    fn batches_a_continuous_task_nothing_waits_on() {
        let mut s = create_serve_schedule(false, false);
        assert!(s.next_batch().unwrap().has("lib:serve"));
    }

    #[test]
    fn runs_a_continuous_task_on_its_own_when_a_task_depends_on_it_then_batches_the_dependent_once_it_has_started()
     {
        let mut s = create_serve_schedule(false, true);
        assert!(s.next_batch().is_none());
        assert_eq!(s.next_task(), some("lib:serve"));

        s.mark_continuous_task_started("lib:serve");
        s.schedule_next_tasks();
        assert!(s.next_batch().unwrap().has("app:build"));
    }

    #[test]
    fn runs_a_continuous_task_with_a_readiness_check_on_its_own() {
        let mut s = create_serve_schedule(true, false);
        assert!(s.next_batch().is_none());
        assert_eq!(s.next_task(), some("lib:serve"));
    }
}

mod next_task_with_filter {
    use super::*;

    fn schedule() -> Harness {
        let mut s = Fixture::new()
            .task("app1:build", BUILD)
            .continuous_task("app2:serve", "awesome-executors:serve")
            .continuous_task("app3:serve", "awesome-executors:serve")
            .roots(&["app1:build", "app2:serve", "app3:serve"])
            .batch_mode(env_batch_off())
            .build();
        s.schedule_next_tasks();
        s
    }

    #[test]
    fn should_return_first_matching_task_when_filter_is_provided() {
        let mut s = schedule();
        let task = s.next_continuous_task().unwrap();
        assert!(s.schedule.graph()[s.idx(&task)].is_continuous());
    }

    #[test]
    fn should_skip_non_matching_tasks() {
        let mut s = schedule();
        assert_eq!(s.next_discrete_task(), some("app1:build"));
    }

    #[test]
    fn should_return_null_when_no_tasks_match_filter() {
        let mut s = schedule();
        s.next_discrete_task();
        assert_eq!(s.next_discrete_task(), None);
    }

    #[test]
    fn should_return_first_task_when_no_filter_is_provided() {
        let mut s = schedule();
        assert!(s.next_task().is_some());
    }
}

mod tasks_waiting_for_a_continuous_dependency_to_be_ready {
    use super::*;

    /// Only the `build` executor has a batch implementation
    fn fixture() -> Fixture {
        Fixture::new()
            .task("app1:build", BUILD)
            .task("lib1:build", BUILD)
            .continuous_task("app1:serve", "awesome-executors:serve")
            .continuous_dep("app1:build", "app1:serve", Some("ready"))
            .roots(&["lib1:build", "app1:serve"])
            .ready_when("app1:serve")
            .default_batch_info(false, false)
            .batch_info(BUILD, true, false)
            .batch_mode(env_batch_on())
    }

    fn create_chain_schedule(probe: bool, api_executor: &str, e2e_executor: &str) -> Harness {
        let mut f = Fixture::new()
            .continuous_task("db:up", "awesome-executors:up")
            .continuous_task("api:serve", api_executor)
            .task("e2e:e2e", e2e_executor)
            .continuous_dep("api:serve", "db:up", Some("ready"))
            .continuous_dep("e2e:e2e", "api:serve", None)
            .roots(&["db:up"])
            .default_batch_info(false, false)
            .batch_info(BUILD, true, false)
            .batch_mode(env_batch_on());
        if probe {
            f = f.ready_when("db:up");
        }
        f.build()
    }

    fn default_chain() -> Harness {
        create_chain_schedule(true, "awesome-executors:serve", "awesome-executors:e2e")
    }

    fn schedule_until_producer_runs() -> Harness {
        let mut s = fixture().build();
        s.schedule_next_tasks();
        let batch = s.next_batch().unwrap();
        assert_eq!(batch.executor_name, BUILD);
        assert!(batch.has("lib1:build"));
        assert!(s.next_batch().is_none());
        assert_eq!(s.next_continuous_task(), some("app1:serve"));
        s
    }

    #[test]
    fn holds_back_the_dependents_of_such_a_task_until_it_has_started() {
        let mut s = default_chain();
        s.schedule_next_tasks();
        assert_eq!(s.next_task(), some("db:up"));
        s.schedule.mark_ready("db:up");
        s.schedule_next_tasks();
        assert_eq!(s.next_task(), some("api:serve"));

        s.schedule_next_tasks();
        assert_eq!(s.next_task(), None);

        s.mark_continuous_task_started("api:serve");
        s.schedule_next_tasks();
        assert_eq!(s.next_task(), some("e2e:e2e"));
    }

    #[test]
    fn holds_back_a_batchable_dependent_of_such_a_task_until_it_has_started() {
        let mut s = create_chain_schedule(true, "awesome-executors:serve", BUILD);
        s.schedule_next_tasks();
        s.next_task();
        s.schedule.mark_ready("db:up");
        s.schedule_next_tasks();
        s.next_task();

        s.schedule_next_tasks();
        assert!(s.next_batch().is_none());
        assert_eq!(s.next_task(), None);

        s.mark_continuous_task_started("api:serve");
        s.schedule_next_tasks();
        assert!(s.next_batch().unwrap().has("e2e:e2e"));
    }

    #[test]
    fn does_not_schedule_such_a_task_while_the_producer_is_not_ready() {
        let mut s = schedule_until_producer_runs();

        s.schedule_next_tasks();
        assert!(s.next_batch().is_none());
        assert_eq!(s.scheduled_task_ids(), Vec::<String>::new());

        s.schedule.mark_ready("app1:serve");
        s.schedule.mark_readiness_pending("app1:serve");
        s.schedule_next_tasks();
        assert!(s.next_batch().is_none());
        assert_eq!(s.scheduled_task_ids(), Vec::<String>::new());

        s.schedule.mark_ready("app1:serve");
        s.schedule_next_tasks();
        assert!(s.next_batch().unwrap().has("app1:build"));
    }

    #[test]
    fn batches_such_a_task_once_the_producer_is_ready() {
        let mut s = schedule_until_producer_runs();

        s.schedule.mark_ready("app1:serve");
        s.schedule_next_tasks();
        assert!(s.next_batch().unwrap().has("app1:build"));
    }

    #[test]
    fn runs_such_a_task_on_its_own_once_the_producer_has_failed_to_become_ready() {
        let mut s = schedule_until_producer_runs();

        s.schedule.mark_readiness_failed("app1:serve");
        s.schedule_next_tasks();
        assert!(s.next_batch().is_none());
        assert_eq!(s.next_discrete_task(), some("app1:build"));
    }

    #[test]
    fn schedules_other_tasks_while_such_a_task_waits_and_reports_the_producer_it_waits_on() {
        let mut s = fixture().batch_mode(env_batch_off()).build();

        s.schedule_next_tasks();
        assert_eq!(s.next_continuous_task(), some("app1:serve"));
        s.schedule_next_tasks();
        assert_eq!(s.next_discrete_task(), some("lib1:build"));
        assert_eq!(s.next_discrete_task(), None);
        assert!(s.oracle.holds.contains(&"app1:serve".to_string()));

        s.schedule.mark_ready("app1:serve");
        s.schedule_next_tasks();
        assert_eq!(s.next_discrete_task(), some("app1:build"));
    }

    #[test]
    fn reports_every_producer_such_a_task_still_waits_on() {
        let mut f = fixture()
            .batch_mode(env_batch_off())
            .continuous_task("lib1:serve", "awesome-executors:serve")
            .continuous_dep("app1:build", "lib1:serve", Some("ready"))
            .ready_when("lib1:serve");
        f.roots.push("lib1:serve".to_string());
        let mut s = f.build();

        s.schedule_next_tasks();
        s.next_continuous_task();
        s.next_continuous_task();
        s.schedule_next_tasks();

        assert_eq!(s.oracle.holds, vec!["app1:serve", "lib1:serve"]);
    }

    #[test]
    fn treats_a_ready_edge_to_a_producer_without_a_probe_as_a_plain_edge() {
        let mut s = create_chain_schedule(false, BUILD, BUILD);
        s.schedule_next_tasks();
        assert_eq!(s.next_task(), some("db:up"));
        s.schedule_next_tasks();
        assert!(s.next_batch().is_none());
        assert_eq!(s.next_task(), some("api:serve"));

        s.schedule_next_tasks();
        assert!(s.next_batch().unwrap().has("e2e:e2e"));
    }

    mod producer_run_by_another_process {
        use super::*;

        fn create_worker_schedule(readiness: Option<TaskReadiness>) -> Harness {
            let mut s = fixture().build_worker(&["app1:build"], readiness);
            s.schedule_next_tasks();
            s
        }

        #[test]
        fn batches_the_task_when_the_row_says_ready() {
            let mut s = create_worker_schedule(Some(TaskReadiness::Ready));
            assert!(s.next_batch().unwrap().has("app1:build"));
        }

        /// Unlike `tasks-schedule.ts`, which lets it take a worker slot and poll
        fn assert_held_until_a_verdict(readiness: Option<TaskReadiness>, ready: bool) {
            let mut s = create_worker_schedule(readiness);
            assert!(s.next_batch().is_none());
            assert_eq!(s.next_task(), None);
            assert_eq!(s.oracle.outside_holds, vec!["app1:serve"]);

            if ready {
                s.schedule.mark_ready("app1:serve");
            } else {
                s.schedule.mark_readiness_failed("app1:serve");
            }
            s.schedule_next_tasks();
            assert!(s.next_batch().is_none());
            assert_eq!(s.next_task(), some("app1:build"));
        }

        #[test]
        fn holds_the_task_until_a_verdict_when_the_row_says_pending() {
            assert_held_until_a_verdict(Some(TaskReadiness::Pending), true);
        }

        #[test]
        fn holds_the_task_until_a_verdict_when_the_row_says_failed() {
            assert_held_until_a_verdict(Some(TaskReadiness::Failed), false);
        }

        #[test]
        fn holds_the_task_until_a_verdict_when_there_is_no_row() {
            assert_held_until_a_verdict(None, true);
        }

        #[test]
        fn holds_the_task_only_once_its_other_dependencies_complete() {
            let f = fixture().batch_mode(env_batch_off());
            let tasks = ["lib1:build", "app1:build"].map(|id| f.task_by_id(id).clone());
            let graph = IndexedTaskGraph::from_parts(
                tasks.to_vec(),
                vec!["lib1:build".to_string()],
                vec![vec![], vec![edge("lib1:build", None)]],
                vec![vec![], vec![]],
            )
            .unwrap();
            let mut s = f.harness(graph, HashMap::new());

            s.schedule_next_tasks();
            assert!(s.oracle.outside_holds.is_empty());
            assert_eq!(s.next_task(), some("lib1:build"));

            s.complete(&["lib1:build"]);
            s.schedule_next_tasks();
            assert_eq!(s.oracle.outside_holds, vec!["app1:serve"]);
            assert_eq!(s.next_task(), None);
        }
    }
}
