//! Exposes the Rust schedule to JS so `tasks-schedule.spec.ts` can hold it to
//! the same behavior as `TasksSchedule`. The orchestrator drives the schedule
//! directly; nothing at runtime goes through this.

use std::collections::HashMap;
use std::sync::Arc;

use napi::bindgen_prelude::*;

use crate::native::tasks::running_tasks_service::TaskReadiness;
use crate::native::tasks::types::TaskGraphEdge;

use super::graph::{IndexedTaskGraph, OrchestratorTask, OrchestratorTaskGraph, TaskIdx};
use super::schedule::{
    BatchExecutorInfo, BatchMode, ScheduleOracle, ScheduledBatch, TasksSchedule,
};

#[napi(object)]
pub struct NativeBatchExecutorInfo {
    pub has_batch_implementation: bool,
    pub prefer_batch: bool,
}

#[napi(object)]
pub struct NativeScheduledBatch {
    pub id: String,
    pub executor_name: String,
    pub task_ids: Vec<String>,
    pub dependencies: Vec<Vec<TaskGraphEdge>>,
    pub continuous_dependencies: Vec<Vec<TaskGraphEdge>>,
    pub roots: Vec<String>,
}

#[napi(object)]
pub struct NativeBatchMode {
    pub option: Option<bool>,
    pub env_enabled: bool,
    pub env_disabled: bool,
}

pub(super) fn to_native_batch(
    graph: &IndexedTaskGraph,
    batch: &ScheduledBatch,
) -> NativeScheduledBatch {
    let ids = |idxs: &[TaskIdx]| idxs.iter().map(|&i| graph.id(i).to_string()).collect();
    NativeScheduledBatch {
        id: batch.id.clone(),
        executor_name: batch.executor_name.clone(),
        task_ids: ids(&batch.tasks),
        dependencies: batch.dependencies.clone(),
        continuous_dependencies: batch.continuous_dependencies.clone(),
        roots: ids(&batch.roots),
    }
}

struct JsOracle<'a> {
    executor_name: Function<'a, String, Option<String>>,
    batch_executor_info: Function<'a, String, NativeBatchExecutorInfo>,
    has_ready_when_config: Function<'a, String, bool>,
    readiness_elsewhere: Function<'a, String, Option<TaskReadiness>>,
    on_readiness_hold: Function<'a, String, ()>,
}

impl<'a> JsOracle<'a> {
    fn from_object(oracle: &Object<'a>) -> Result<Self> {
        Ok(Self {
            executor_name: oracle.get_named_property("executorName")?,
            batch_executor_info: oracle.get_named_property("batchExecutorInfo")?,
            has_ready_when_config: oracle.get_named_property("hasReadyWhenConfig")?,
            readiness_elsewhere: oracle.get_named_property("readinessElsewhere")?,
            on_readiness_hold: oracle.get_named_property("onReadinessHold")?,
        })
    }
}

impl ScheduleOracle for JsOracle<'_> {
    fn executor_name(&mut self, task: &OrchestratorTask) -> anyhow::Result<Option<String>> {
        Ok(self.executor_name.call(task.id.clone())?)
    }

    fn batch_executor_info(
        &mut self,
        task: &OrchestratorTask,
    ) -> anyhow::Result<BatchExecutorInfo> {
        let info = self.batch_executor_info.call(task.id.clone())?;
        Ok(BatchExecutorInfo {
            has_batch_implementation: info.has_batch_implementation,
            prefer_batch: info.prefer_batch,
        })
    }

    fn has_ready_when_config(&mut self, task: &OrchestratorTask) -> anyhow::Result<bool> {
        Ok(self.has_ready_when_config.call(task.id.clone())?)
    }

    fn readiness_elsewhere(&mut self, producer_id: &str) -> anyhow::Result<Option<TaskReadiness>> {
        Ok(self.readiness_elsewhere.call(producer_id.to_string())?)
    }

    fn on_readiness_hold(&mut self, producer_id: &str) -> anyhow::Result<()> {
        Ok(self.on_readiness_hold.call(producer_id.to_string())?)
    }
}

#[napi]
pub struct NativeTasksSchedule {
    schedule: TasksSchedule,
}

#[napi]
impl NativeTasksSchedule {
    #[napi(constructor)]
    pub fn new(
        graph: OrchestratorTaskGraph,
        probed_producers: HashMap<String, Vec<String>>,
    ) -> anyhow::Result<Self> {
        let graph = Arc::new(IndexedTaskGraph::new(graph)?);
        Ok(Self {
            schedule: TasksSchedule::new(graph, probed_producers),
        })
    }

    #[napi]
    pub fn init(
        &mut self,
        estimated_task_timings: HashMap<String, f64>,
        project_dependencies: HashMap<String, f64>,
    ) {
        self.schedule
            .init(estimated_task_timings, project_dependencies);
    }

    #[napi(
        ts_args_type = "batchMode: NativeBatchMode, oracle: { executorName(taskId: string): string | null; batchExecutorInfo(taskId: string): NativeBatchExecutorInfo; hasReadyWhenConfig(taskId: string): boolean; readinessElsewhere(producerId: string): TaskReadiness | null; onReadinessHold(producerId: string): void }"
    )]
    pub fn schedule_next_tasks(
        &mut self,
        batch_mode: NativeBatchMode,
        oracle: Object,
    ) -> Result<()> {
        let mut oracle = JsOracle::from_object(&oracle)?;
        self.schedule
            .schedule_next_tasks(
                BatchMode {
                    option: batch_mode.option,
                    env_enabled: batch_mode.env_enabled,
                    env_disabled: batch_mode.env_disabled,
                },
                &mut oracle,
            )
            .map_err(|e| Error::from_reason(e.to_string()))
    }

    #[napi]
    pub fn mark_continuous_task_started(&mut self, task_id: String) {
        if let Some(idx) = self.schedule.graph().idx(&task_id) {
            self.schedule.mark_continuous_task_started(idx);
        }
    }

    #[napi]
    pub fn mark_ready(&mut self, task_id: String) {
        self.schedule.mark_ready(&task_id);
    }

    #[napi]
    pub fn mark_readiness_failed(&mut self, task_id: String) {
        self.schedule.mark_readiness_failed(&task_id);
    }

    #[napi]
    pub fn mark_readiness_pending(&mut self, task_id: String) {
        self.schedule.mark_readiness_pending(&task_id);
    }

    #[napi]
    pub fn has_tasks(&self) -> bool {
        self.schedule.has_tasks()
    }

    #[napi]
    pub fn complete(&mut self, task_ids: Vec<String>) {
        let graph = Arc::clone(self.schedule.graph());
        let idxs: Vec<TaskIdx> = task_ids.iter().filter_map(|id| graph.idx(id)).collect();
        self.schedule.complete(&idxs);
    }

    #[napi]
    pub fn scheduled_task_ids(&self) -> Vec<String> {
        let graph = self.schedule.graph();
        self.schedule
            .scheduled_tasks()
            .iter()
            .map(|&i| graph.id(i).to_string())
            .collect()
    }

    #[napi]
    pub fn scheduled_batches(&self) -> Vec<NativeScheduledBatch> {
        let graph = self.schedule.graph();
        self.schedule
            .scheduled_batches()
            .map(|b| to_native_batch(graph, b))
            .collect()
    }

    #[napi(ts_args_type = "filter?: (taskId: string) => boolean")]
    pub fn next_task(&mut self, filter: Option<Function<String, bool>>) -> Result<Option<String>> {
        let graph = Arc::clone(self.schedule.graph());
        let next = match filter {
            None => self.schedule.next_task(None),
            Some(filter) => {
                // A throwing filter ends the search with no match, as the
                // throw does in JS, so no later task is taken
                let error = std::cell::RefCell::new(None);
                let keep = |idx: TaskIdx| {
                    if error.borrow().is_some() {
                        return false;
                    }
                    match filter.call(graph.id(idx).to_string()) {
                        Ok(keep) => keep,
                        Err(e) => {
                            *error.borrow_mut() = Some(e);
                            false
                        }
                    }
                };
                let next = self.schedule.next_task(Some(&keep));
                if let Some(e) = error.into_inner() {
                    return Err(e);
                }
                next
            }
        };
        Ok(next.map(|i| graph.id(i).to_string()))
    }

    #[napi]
    pub fn next_batch(&mut self) -> Option<NativeScheduledBatch> {
        let batch = self.schedule.next_batch()?;
        Some(to_native_batch(self.schedule.graph(), &batch))
    }

    #[napi]
    pub fn incomplete_task_ids(&self) -> Vec<String> {
        let graph = self.schedule.graph();
        self.schedule
            .incomplete_tasks()
            .map(|i| graph.id(i).to_string())
            .collect()
    }

    #[napi]
    pub fn estimated_task_timings(&self) -> HashMap<String, f64> {
        self.schedule.estimated_task_timings().clone()
    }
}
