use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use napi::bindgen_prelude::External;
use nx_core::db::connection::NxDbConnection;
use nx_core::tasks::task_history as core;

use crate::tasks::types::TaskTarget;

#[napi(object)]
pub struct TaskRun {
    pub hash: String,
    pub status: String,
    pub code: i16,
    pub start: i64,
    pub end: i64,
}

impl From<TaskRun> for core::TaskRun {
    fn from(run: TaskRun) -> Self {
        Self {
            hash: run.hash,
            status: run.status,
            code: run.code,
            start: run.start,
            end: run.end,
        }
    }
}

#[napi]
pub struct NxTaskHistory {
    inner: core::NxTaskHistory,
}

#[napi]
impl NxTaskHistory {
    #[napi(constructor)]
    pub fn new(
        #[napi(ts_arg_type = "ExternalObject<NxDbConnection>")] db: &External<
            Arc<Mutex<NxDbConnection>>,
        >,
    ) -> anyhow::Result<Self> {
        Ok(Self {
            inner: core::NxTaskHistory::new(db)?,
        })
    }

    #[napi]
    pub fn record_task_runs(&self, task_runs: Vec<TaskRun>) -> anyhow::Result<()> {
        self.inner
            .record_task_runs(task_runs.into_iter().map(Into::into).collect())
    }

    #[napi]
    pub fn get_flaky_tasks(&self, hashes: Vec<String>) -> anyhow::Result<Vec<String>> {
        self.inner.get_flaky_tasks(hashes)
    }

    #[napi]
    pub fn get_estimated_task_timings(
        &self,
        targets: Vec<TaskTarget>,
    ) -> anyhow::Result<HashMap<String, f64>> {
        self.inner
            .get_estimated_task_timings(targets.into_iter().map(Into::into).collect())
    }
}
