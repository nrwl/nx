//! Exposes the Rust schedule to JS so `tasks-schedule.spec.ts` can hold it to
//! the same behavior as `TasksSchedule`. The orchestrator drives the schedule
//! directly; nothing at runtime goes through this.

use std::collections::HashMap;
use std::sync::Arc;

use napi::bindgen_prelude::*;

use crate::native::tasks::running_tasks_service::TaskReadiness;
use crate::native::tasks::types::TaskGraphEdge;

use super::core::{StaticOracle, TaskStatic};
use super::graph::{IndexedTaskGraph, TaskIdx};
use super::schedule;
use crate::native::project_graph::types::ProjectGraph;
use crate::native::project_graph::utils::count_dependents;
use crate::native::tasks::types::TaskGraph;
use napi::bindgen_prelude::External;

/// What `TaskStatic` tells the schedule about a task
#[napi(object)]
pub struct ScheduleFacts {
    pub has_batch_implementation: bool,
    pub prefer_batch: bool,
    pub batch_info_error: Option<String>,
    pub has_ready_when_config: bool,
}

impl From<ScheduleFacts> for TaskStatic {
    fn from(f: ScheduleFacts) -> Self {
        TaskStatic {
            batch_info: match f.batch_info_error {
                Some(e) => Err(e),
                None => Ok((f.has_batch_implementation, f.prefer_batch)),
            },
            has_ready_when_config: f.has_ready_when_config,
            overrides_hash: String::new(),
            command_hash: None,
            env_owner_target: None,
            stream_output: false,
            run_commands_options: None,
            fork_message: None,
            direct_output: false,
            ready_when: None,
            batch_task_json: None,
        }
    }
}

#[napi(object)]
pub struct ScheduledBatch {
    pub id: String,
    pub executor_name: String,
    pub task_ids: Vec<String>,
    pub dependencies: Vec<Vec<TaskGraphEdge>>,
    pub continuous_dependencies: Vec<Vec<TaskGraphEdge>>,
    pub roots: Vec<String>,
}

#[napi(object)]
pub struct BatchMode {
    pub option: Option<bool>,
    pub env_enabled: bool,
    pub env_disabled: bool,
}

pub(super) fn to_native_batch(
    graph: &IndexedTaskGraph,
    batch: &schedule::ScheduledBatch,
) -> ScheduledBatch {
    let ids = |idxs: &[TaskIdx]| idxs.iter().map(|&i| graph.id(i).to_string()).collect();
    ScheduledBatch {
        id: batch.id.clone(),
        executor_name: batch.executor_name.clone(),
        task_ids: ids(&batch.tasks),
        dependencies: batch.dependencies.clone(),
        continuous_dependencies: batch.continuous_dependencies.clone(),
        roots: ids(&batch.roots),
    }
}

#[napi]
pub struct TasksSchedule {
    project_graph: Arc<ProjectGraph>,
    schedule: schedule::TasksSchedule,
    statics: Vec<TaskStatic>,
}

#[napi]
impl TasksSchedule {
    #[napi(constructor)]
    pub fn new(
        graph: TaskGraph,
        #[napi(ts_arg_type = "ExternalObject<ProjectGraph>")] project_graph: &External<
            Arc<ProjectGraph>,
        >,
        probed_producers: HashMap<String, Vec<String>>,
        facts: Vec<ScheduleFacts>,
    ) -> anyhow::Result<Self> {
        let graph = Arc::new(IndexedTaskGraph::new(graph)?);
        anyhow::ensure!(
            facts.len() == graph.len(),
            "Schedule facts are not aligned with the task graph"
        );
        Ok(Self {
            schedule: schedule::TasksSchedule::new(graph, probed_producers),
            project_graph: Arc::clone(project_graph),
            statics: facts.into_iter().map(TaskStatic::from).collect(),
        })
    }

    #[napi]
    pub fn init(&mut self, estimated_task_timings: HashMap<String, f64>) {
        let projects = self
            .schedule
            .graph()
            .tasks
            .iter()
            .map(|t| t.target.project.as_str());
        let project_dependencies = count_dependents(&self.project_graph, projects);
        self.schedule
            .init(estimated_task_timings, project_dependencies);
    }

    /// The producers it held tasks back on, in order
    #[napi]
    pub fn schedule_next_tasks(
        &mut self,
        batch_mode: BatchMode,
        readiness_elsewhere: HashMap<String, TaskReadiness>,
    ) -> Result<Vec<String>> {
        let graph = Arc::clone(self.schedule.graph());
        let readiness = |id: &str| readiness_elsewhere.get(id).copied();
        let mut holds = vec![];
        let mut oracle = StaticOracle {
            graph: &graph,
            project_graph: &self.project_graph,
            statics: &self.statics,
            readiness_elsewhere: &readiness,
            holds: &mut holds,
        };
        self.schedule
            .schedule_next_tasks(
                schedule::BatchMode {
                    option: batch_mode.option,
                    env_enabled: batch_mode.env_enabled,
                    env_disabled: batch_mode.env_disabled,
                },
                &mut oracle,
            )
            .map_err(|e| Error::from_reason(e.to_string()))?;
        Ok(holds)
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
    pub fn scheduled_batches(&self) -> Vec<ScheduledBatch> {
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
    pub fn next_batch(&mut self) -> Option<ScheduledBatch> {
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
