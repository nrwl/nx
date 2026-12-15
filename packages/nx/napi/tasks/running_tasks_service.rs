use std::sync::{Arc, Mutex};

use napi::bindgen_prelude::External;
use nx_core::db::connection::NxDbConnection;
use nx_core::tasks::running_tasks_service as core;

#[napi]
pub enum TaskReadiness {
    Pending,
    Ready,
    Failed,
}

impl From<TaskReadiness> for core::TaskReadiness {
    fn from(readiness: TaskReadiness) -> Self {
        match readiness {
            TaskReadiness::Pending => Self::Pending,
            TaskReadiness::Ready => Self::Ready,
            TaskReadiness::Failed => Self::Failed,
        }
    }
}

impl From<core::TaskReadiness> for TaskReadiness {
    fn from(readiness: core::TaskReadiness) -> Self {
        match readiness {
            core::TaskReadiness::Pending => Self::Pending,
            core::TaskReadiness::Ready => Self::Ready,
            core::TaskReadiness::Failed => Self::Failed,
        }
    }
}

#[napi]
pub struct RunningTasksService {
    inner: core::RunningTasksService,
}

#[napi]
impl RunningTasksService {
    #[napi(constructor)]
    pub fn new(
        #[napi(ts_arg_type = "ExternalObject<NxDbConnection>")] db: &External<
            Arc<Mutex<NxDbConnection>>,
        >,
    ) -> anyhow::Result<Self> {
        Ok(Self {
            inner: core::RunningTasksService::new(db)?,
        })
    }

    #[napi]
    pub fn get_running_tasks(&self, ids: Vec<String>) -> anyhow::Result<Vec<String>> {
        self.inner.get_running_tasks(ids)
    }

    #[napi]
    pub fn add_running_task(&mut self, task_id: String) -> anyhow::Result<()> {
        self.inner.add_running_task(task_id)
    }

    /// Release this process's claim on a task and its readiness. A row another
    /// process has since taken over is left in place.
    #[napi]
    pub fn remove_running_task(&self, task_id: String) -> anyhow::Result<()> {
        self.inner.remove_running_task(task_id)
    }

    /// No-op unless this process holds the task's claim, so a late or displaced
    /// probe result cannot overwrite the current owner's verdict. `url` is the
    /// address the task reported, written with its status so a reader never
    /// sees one without the other.
    #[napi]
    pub fn set_task_readiness(
        &self,
        task_id: String,
        status: TaskReadiness,
        url: Option<String>,
    ) -> anyhow::Result<()> {
        self.inner.set_task_readiness(task_id, status.into(), url)
    }

    /// `None` when the task is not running.
    #[napi]
    pub fn get_task_readiness(&self, task_id: String) -> anyhow::Result<Option<TaskReadiness>> {
        Ok(self.inner.get_task_readiness(task_id)?.map(Into::into))
    }

    /// The address a running task reported with its readiness, if any.
    #[napi]
    pub fn get_task_ready_url(&self, task_id: String) -> anyhow::Result<Option<String>> {
        self.inner.get_task_ready_url(task_id)
    }
}
