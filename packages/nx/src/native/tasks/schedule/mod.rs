//! Port of `tasks-runner/tasks-schedule.ts`. Keep the two in step:
//! `schedule/tests.rs` ports `tasks-schedule.spec.ts`.

use std::cmp::Ordering;
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::Arc;

use crate::native::tasks::running_tasks_service::TaskReadiness;
use crate::native::tasks::task_history::NxTaskHistory;

use super::batch_graph::BatchGraph;
use super::graph::{EdgeKind, IndexedTaskGraph, PerTask, RemainingGraph, TaskIdx};
use crate::native::tasks::types::Task;

#[cfg(test)]
mod tests;

pub struct BatchExecutorInfo {
    pub has_batch_implementation: bool,
    pub prefer_batch: bool,
}

/// What the schedule asks of the workspace while it runs. Asked lazily, where
/// `tasks-schedule.ts` asks, so a lookup that throws fails at the same point.
pub trait ScheduleOracle {
    fn executor_name(&mut self, task: &Task) -> anyhow::Result<Option<String>>;
    fn batch_executor_info(&mut self, task: &Task) -> anyhow::Result<BatchExecutorInfo>;
    fn has_ready_when_config(&mut self, task: &Task) -> anyhow::Result<bool>;
    /// Readiness of a producer outside this schedule's task graph
    fn readiness_elsewhere(&mut self, producer_id: &str) -> anyhow::Result<Option<TaskReadiness>>;
    fn on_readiness_hold(&mut self, producer_id: &str) -> anyhow::Result<()>;
    /// A task waits on this producer outside the graph; it stays held until
    /// `mark_ready` or `mark_readiness_failed` names the producer
    fn on_outside_hold(&mut self, producer_id: &str) -> anyhow::Result<()>;
}

#[derive(Clone, Copy, Debug, Default)]
pub struct BatchMode {
    /// `--batch`
    pub option: Option<bool>,
    /// `NX_BATCH_MODE`, read when the schedule runs
    pub env_enabled: bool,
    pub env_disabled: bool,
}

struct BatchInProgress {
    batch: BatchGraph,
    /// Index of each task in `batch.tasks`
    positions: HashMap<TaskIdx, usize>,
}

impl BatchInProgress {
    fn new(executor_name: String) -> Self {
        Self {
            batch: BatchGraph {
                id: String::new(),
                executor_name,
                tasks: vec![],
                dependencies: vec![],
                continuous_dependencies: vec![],
                roots: vec![],
            },
            positions: HashMap::new(),
        }
    }

    fn contains(&self, idx: TaskIdx) -> bool {
        self.positions.contains_key(&idx)
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Readiness {
    Ready,
    Failed,
}

pub struct TasksSchedule {
    graph: Arc<IndexedTaskGraph>,
    not_scheduled: RemainingGraph,
    /// `reverseTaskDeps`: a completed task's own entry is dropped
    reverse_deps: PerTask<Option<Vec<TaskIdx>>>,
    scheduled_batches: VecDeque<BatchGraph>,
    scheduled_tasks: Vec<TaskIdx>,
    running: HashSet<TaskIdx>,
    /// Continuous tasks with ready edges, queued but not spawned; their
    /// dependents stay unreleased
    pending_start: HashSet<TaskIdx>,
    completed: PerTask<bool>,
    readiness: HashMap<String, Readiness>,
    /// Probed producers by task id, read from the full graph
    probed_producers: HashMap<String, Vec<String>>,
    task_history: NxTaskHistory,
    estimated_task_timings: HashMap<String, f64>,
    /// Count of project dependencies by project; absent until `init`
    project_dependencies: HashMap<String, f64>,
    batch_counters: HashMap<String, u32>,
}

impl TasksSchedule {
    pub fn new(
        graph: Arc<IndexedTaskGraph>,
        probed_producers: HashMap<String, Vec<String>>,
        task_history: NxTaskHistory,
    ) -> Self {
        let n = graph.len();
        Self {
            not_scheduled: RemainingGraph::new(&graph),
            reverse_deps: graph.indices().map(|i| Some(graph.dependents(i))).collect(),
            scheduled_batches: VecDeque::new(),
            scheduled_tasks: vec![],
            running: HashSet::new(),
            pending_start: HashSet::new(),
            completed: PerTask(vec![false; n]),
            readiness: HashMap::new(),
            probed_producers,
            task_history,
            estimated_task_timings: HashMap::new(),
            project_dependencies: HashMap::new(),
            batch_counters: HashMap::new(),
            graph,
        }
    }

    pub fn graph(&self) -> &Arc<IndexedTaskGraph> {
        &self.graph
    }

    /// What `init` reads: task history timings and project dependency counts
    pub fn init(&mut self, project_dependencies: HashMap<String, f64>) -> anyhow::Result<()> {
        let targets = self.graph.tasks().map(|t| t.target.clone()).collect();
        self.estimated_task_timings = self.task_history.get_estimated_task_timings(targets)?;
        self.project_dependencies = project_dependencies;
        Ok(())
    }

    pub fn estimated_task_timings(&self) -> &HashMap<String, f64> {
        &self.estimated_task_timings
    }

    pub fn mark_continuous_task_started(&mut self, idx: TaskIdx) {
        self.pending_start.remove(&idx);
    }

    pub fn mark_ready(&mut self, task_id: &str) {
        self.readiness.insert(task_id.to_string(), Readiness::Ready);
    }

    pub fn mark_readiness_failed(&mut self, task_id: &str) {
        self.readiness
            .insert(task_id.to_string(), Readiness::Failed);
    }

    pub fn mark_readiness_pending(&mut self, task_id: &str) {
        self.readiness.remove(task_id);
    }

    pub fn has_tasks(&self) -> bool {
        self.scheduled_batches.len() + self.scheduled_tasks.len() + self.not_scheduled.len() != 0
    }

    /// No batch is scheduled and no task is left to schedule
    pub fn has_only_scheduled_tasks(&self) -> bool {
        self.scheduled_batches.is_empty() && self.not_scheduled.is_empty()
    }

    pub fn complete(&mut self, ids: &[TaskIdx]) {
        let removed: HashSet<TaskIdx> = ids.iter().copied().collect();
        for &idx in ids {
            self.completed[idx] = true;
            self.running.remove(&idx);
            self.reverse_deps[idx] = None;
        }
        self.scheduled_tasks.retain(|t| !removed.contains(t));
        // A task is only listed as a dependent of its own dependencies
        for &idx in ids {
            let graph = &self.graph;
            let deps = graph.deps(idx, EdgeKind::Dependency);
            for dep in deps.chain(graph.deps(idx, EdgeKind::Continuous)) {
                if let Some(dependents) = self.reverse_deps[dep].as_mut() {
                    dependents.retain(|d| !removed.contains(d));
                }
            }
        }
        self.not_scheduled.remove(&self.graph, ids);
    }

    pub fn is_completed(&self, idx: TaskIdx) -> bool {
        self.completed[idx]
    }

    pub fn scheduled_tasks(&self) -> &[TaskIdx] {
        &self.scheduled_tasks
    }

    pub fn scheduled_batches(&self) -> impl Iterator<Item = &BatchGraph> {
        self.scheduled_batches.iter()
    }

    pub fn next_task(&mut self, filter: Option<&dyn Fn(TaskIdx) -> bool>) -> Option<TaskIdx> {
        if self.scheduled_tasks.is_empty() {
            return None;
        }
        let Some(filter) = filter else {
            return Some(self.scheduled_tasks.remove(0));
        };
        let pos = self.scheduled_tasks.iter().position(|&t| filter(t))?;
        Some(self.scheduled_tasks.remove(pos))
    }

    pub fn next_batch(&mut self) -> Option<BatchGraph> {
        self.scheduled_batches.pop_front()
    }

    pub fn incomplete_tasks(&self) -> impl Iterator<Item = TaskIdx> + '_ {
        self.graph.indices().filter(|&i| !self.completed[i])
    }

    pub fn schedule_next_tasks(
        &mut self,
        batch_mode: BatchMode,
        oracle: &mut dyn ScheduleOracle,
    ) -> anyhow::Result<()> {
        // Individual tasks are filtered by preferBatch in process_task_for_batches
        if batch_mode.option != Some(false) && !batch_mode.env_disabled {
            self.schedule_batches(batch_mode, oracle)?;
        }
        let mut to_schedule = vec![];
        for root in self.not_scheduled.roots() {
            if self.can_be_scheduled(root, oracle)? {
                to_schedule.push(root);
                // So later roots in this pass gate on parallelism
                self.running.insert(root);
            }
        }
        if !to_schedule.is_empty() {
            self.schedule_task_batch(&to_schedule);
        }
        Ok(())
    }

    fn schedule_task_batch(&mut self, ids: &[TaskIdx]) {
        self.not_scheduled.remove(&self.graph, ids);
        for &idx in ids {
            self.scheduled_tasks.push(idx);
            self.running.insert(idx);
            if self.graph[idx].is_continuous() && !self.probed_producers_of(idx).is_empty() {
                self.pending_start.insert(idx);
            }
        }
        self.sort_scheduled_tasks();
    }

    fn reverse_dep_count(&self, idx: TaskIdx) -> usize {
        self.reverse_deps[idx].as_ref().map_or(0, |d| d.len())
    }

    fn sort_scheduled_tasks(&mut self) {
        let mut scheduled = std::mem::take(&mut self.scheduled_tasks);
        // Stable, like Array.prototype.sort, so ties keep their order
        scheduled.sort_by(|&a, &b| self.compare_scheduled(a, b));
        self.scheduled_tasks = scheduled;
    }

    /// Most depended-on first, then the project with the most project
    /// dependencies, then unknown durations, then the longest
    fn compare_scheduled(&self, a: TaskIdx, b: TaskIdx) -> Ordering {
        let by_dependents = self.reverse_dep_count(b).cmp(&self.reverse_dep_count(a));
        if by_dependents != Ordering::Equal {
            return by_dependents;
        }
        let deps_of = |idx: TaskIdx| {
            self.project_dependencies
                .get(&self.graph[idx].target.project)
                .copied()
        };
        match (deps_of(a), deps_of(b)) {
            (Some(da), Some(db)) => {
                let by_project = db.partial_cmp(&da).unwrap_or(Ordering::Equal);
                if by_project != Ordering::Equal {
                    return by_project;
                }
            }
            // JS compares NaN here, which sorts as equal and stops the comparison
            _ => return Ordering::Equal,
        }
        let timing = |idx: TaskIdx| {
            self.estimated_task_timings
                .get(self.graph.id(idx))
                .copied()
                .filter(|t| *t != 0.0)
        };
        match (timing(a), timing(b)) {
            (None, None) => Ordering::Equal,
            (None, Some(_)) => Ordering::Less,
            (Some(_), None) => Ordering::Greater,
            (Some(ta), Some(tb)) => tb.partial_cmp(&ta).unwrap_or(Ordering::Equal),
        }
    }

    fn schedule_batches(
        &mut self,
        batch_mode: BatchMode,
        oracle: &mut dyn ScheduleOracle,
    ) -> anyhow::Result<()> {
        let mut batches: Vec<BatchInProgress> = vec![];
        for root in self.not_scheduled.roots() {
            let task = &self.graph[root];
            // JS rejects an empty name too (`!executorName`)
            let Some(executor_name) = oracle.executor_name(task)?.filter(|n| !n.is_empty()) else {
                anyhow::bail!(
                    "Target \"{}:{}\" does not have an executor configured",
                    task.target.project,
                    task.target.target
                );
            };
            let mut visited = HashSet::new();
            self.process_task_for_batches(
                &mut batches,
                root,
                &executor_name,
                true,
                &mut visited,
                batch_mode,
                oracle,
            )?;
        }
        for batch in batches {
            self.schedule_batch(batch.batch);
        }
        Ok(())
    }

    fn schedule_batch(&mut self, mut batch: BatchGraph) {
        let counter = self
            .batch_counters
            .entry(batch.executor_name.clone())
            .or_insert(0);
        *counter += 1;
        batch.id = format!("{} {}", batch.executor_name, counter);
        self.not_scheduled.remove(&self.graph, &batch.tasks);
        self.scheduled_batches.push_back(batch);
    }

    #[allow(clippy::too_many_arguments)]
    fn process_task_for_batches(
        &mut self,
        batches: &mut Vec<BatchInProgress>,
        idx: TaskIdx,
        root_executor_name: &str,
        is_root: bool,
        visited: &mut HashSet<TaskIdx>,
        batch_mode: BatchMode,
        oracle: &mut dyn ScheduleOracle,
    ) -> anyhow::Result<()> {
        if visited.contains(&idx) {
            return Ok(());
        }
        let batch_pos = batches
            .iter()
            .position(|b| b.batch.executor_name == root_executor_name);
        if !self.can_batch_task_be_scheduled(idx, batch_pos.map(|p| &batches[p]), oracle)? {
            return Ok(());
        }

        // A batch never waits, so a task joins one once its probed producers
        // are ready. A continuous task that something waits on, or that
        // declares a probe, runs alone
        let graph = Arc::clone(&self.graph);
        let task = &graph[idx];
        if task.is_continuous()
            && (self.reverse_dep_count(idx) > 0 || oracle.has_ready_when_config(task)?)
        {
            return Ok(());
        }
        for producer in self.probed_producers_of(idx).to_vec() {
            if !self.is_producer_ready(&producer, oracle)? {
                return Ok(());
            }
        }

        let info = oracle.batch_executor_info(task)?;
        if oracle.executor_name(task)?.as_deref() != Some(root_executor_name) {
            return Ok(());
        }
        if !info.has_batch_implementation {
            return Ok(());
        }
        let batch_forced = batch_mode.option == Some(true) || batch_mode.env_enabled;
        if !batch_forced && !info.prefer_batch {
            return Ok(());
        }

        visited.insert(idx);

        let pos = match batch_pos {
            Some(p) => p,
            None => {
                batches.push(BatchInProgress::new(root_executor_name.to_string()));
                batches.len() - 1
            }
        };
        let deps = self.not_scheduled.edges(&graph, idx, false);
        let continuous_deps = self.not_scheduled.edges(&graph, idx, true);
        let BatchInProgress { batch, positions } = &mut batches[pos];
        match positions.get(&idx).copied() {
            Some(existing) => {
                batch.dependencies[existing] = deps;
                batch.continuous_dependencies[existing] = continuous_deps;
            }
            None => {
                positions.insert(idx, batch.tasks.len());
                batch.tasks.push(idx);
                batch.dependencies.push(deps);
                batch.continuous_dependencies.push(continuous_deps);
            }
        }
        if is_root {
            batch.roots.push(idx);
        }

        let dependents = self.reverse_deps[idx].clone().unwrap_or_default();
        for dependent in dependents {
            self.process_task_for_batches(
                batches,
                dependent,
                root_executor_name,
                false,
                visited,
                batch_mode,
                oracle,
            )?;
        }
        Ok(())
    }

    fn probed_producers_of(&self, idx: TaskIdx) -> &[String] {
        self.probed_producers
            .get(self.graph.id(idx))
            .map_or(&[], |p| p.as_slice())
    }

    fn is_producer_ready(
        &self,
        producer_id: &str,
        oracle: &mut dyn ScheduleOracle,
    ) -> anyhow::Result<bool> {
        if self.graph.idx(producer_id).is_some() {
            return Ok(self.readiness.get(producer_id) == Some(&Readiness::Ready));
        }
        Ok(oracle.readiness_elsewhere(producer_id)? == Some(TaskReadiness::Ready))
    }

    fn can_batch_task_be_scheduled(
        &self,
        idx: TaskIdx,
        batch: Option<&BatchInProgress>,
        oracle: &mut dyn ScheduleOracle,
    ) -> anyhow::Result<bool> {
        if !self.graph[idx].is_parallelizable() {
            return Ok(false);
        }
        let deps_done = self
            .graph
            .deps(idx, EdgeKind::Dependency)
            .all(|d| self.completed[d] || batch.is_some_and(|b| b.contains(d)));
        if !deps_done {
            return Ok(false);
        }
        self.are_continuous_dependencies_ready(idx, oracle)
    }

    fn are_continuous_dependencies_ready(
        &self,
        idx: TaskIdx,
        oracle: &mut dyn ScheduleOracle,
    ) -> anyhow::Result<bool> {
        let started = self
            .graph
            .deps(idx, EdgeKind::Continuous)
            .all(|d| self.running.contains(&d) && !self.pending_start.contains(&d));
        if !started {
            return Ok(false);
        }
        let pending: Vec<&String> = self
            .probed_producers_of(idx)
            .iter()
            .filter(|p| self.graph.idx(p).is_some() && !self.readiness.contains_key(*p))
            .collect();
        for producer in &pending {
            oracle.on_readiness_hold(producer)?;
        }
        Ok(pending.is_empty())
    }

    /// Not in `tasks-schedule.ts`, which lets the task take a worker slot and
    /// poll there. Asked last, so the poll starts once nothing else holds it
    fn are_outside_producers_settled(
        &self,
        idx: TaskIdx,
        oracle: &mut dyn ScheduleOracle,
    ) -> anyhow::Result<bool> {
        let pending: Vec<&String> = self
            .probed_producers_of(idx)
            .iter()
            .filter(|p| self.graph.idx(p).is_none() && !self.readiness.contains_key(*p))
            .collect();
        for producer in &pending {
            oracle.on_outside_hold(producer)?;
        }
        Ok(pending.is_empty())
    }

    fn can_be_scheduled(
        &self,
        idx: TaskIdx,
        oracle: &mut dyn ScheduleOracle,
    ) -> anyhow::Result<bool> {
        let deps_done = self
            .graph
            .deps(idx, EdgeKind::Dependency)
            .all(|d| self.completed[d]);
        let continuous_ready = self.are_continuous_dependencies_ready(idx, oracle)?;
        if !deps_done || !continuous_ready {
            return Ok(false);
        }
        if !self.are_outside_producers_settled(idx, oracle)? {
            return Ok(false);
        }
        if self.running.is_empty() {
            return Ok(true);
        }
        let serial_running = self
            .running
            .iter()
            .any(|&t| !self.graph[t].is_parallelizable());
        Ok(!serial_running && self.graph[idx].is_parallelizable())
    }
}
