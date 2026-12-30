use std::sync::{Arc, Mutex};

use napi::bindgen_prelude::External;
use nx_core::db::connection::NxDbConnection;
use nx_core::tasks::details as core;

#[napi(object)]
pub struct HashedTask {
    pub hash: String,
    pub project: String,
    pub target: String,
    pub configuration: Option<String>,
}

impl From<HashedTask> for core::HashedTask {
    fn from(task: HashedTask) -> Self {
        Self {
            hash: task.hash,
            project: task.project,
            target: task.target,
            configuration: task.configuration,
        }
    }
}

#[napi]
pub struct TaskDetails {
    inner: core::TaskDetails,
}

#[napi]
impl TaskDetails {
    #[napi(constructor)]
    pub fn new(
        #[napi(ts_arg_type = "ExternalObject<NxDbConnection>")] db: &External<
            Arc<Mutex<NxDbConnection>>,
        >,
    ) -> anyhow::Result<Self> {
        Ok(Self {
            inner: core::TaskDetails::new(db)?,
        })
    }

    #[napi]
    pub fn record_task_details(&self, tasks: Vec<HashedTask>) -> anyhow::Result<()> {
        self.inner
            .record_task_details(tasks.into_iter().map(Into::into).collect())
    }
}
