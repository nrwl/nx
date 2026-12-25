use std::sync::{Arc, Mutex};

use napi::bindgen_prelude::External;
use nx_core::db::connection::NxDbConnection;
use nx_core::tasks::task_invocation_tracker as core;

#[napi(object)]
pub struct InvocationRecord {
    pub pid: u32,
    pub task_id: String,
}

impl From<core::InvocationRecord> for InvocationRecord {
    fn from(record: core::InvocationRecord) -> Self {
        Self {
            pid: record.pid,
            task_id: record.task_id,
        }
    }
}

/// Tracks which tasks each Nx process in a nested process tree is running, so
/// that a task which re-invokes itself can be reported instead of looping
/// forever.
///
/// Every process in the tree shares a `root_pid`, but sharing a root does not
/// imply a parent/child relationship: sibling Nx processes are common and
/// legitimate (N atomized e2e specs each spawning the same `serve-static` web
/// server, or two parallel tasks that each shell out to `nx run lib:build`).
/// Only an invocation belonging to an actual *ancestor* of this process is a
/// loop, so the check is scoped to `ancestor_pids` rather than to the whole
/// tree.
#[napi]
pub struct TaskInvocationTracker {
    inner: core::TaskInvocationTracker,
}

#[napi]
impl TaskInvocationTracker {
    #[napi(constructor)]
    pub fn new(
        #[napi(ts_arg_type = "ExternalObject<NxDbConnection>")] db: &External<
            Arc<Mutex<NxDbConnection>>,
        >,
        root_pid: u32,
        ancestor_pids: Vec<u32>,
    ) -> anyhow::Result<Self> {
        Ok(Self {
            inner: core::TaskInvocationTracker::new(db, root_pid, ancestor_pids)?,
        })
    }

    /// Register a task as invoked by the process identified by `pid`.
    ///
    /// Returns the invocation chain when an ancestor process is already running
    /// this task, which is a genuine loop. The chain lists every task invoked
    /// along the ancestry path, outermost first. Returns `null` when the task
    /// was registered, including when a *sibling* process is already running it.
    ///
    /// An ancestor running this task with the *same* overrides is a loop
    /// immediately. An ancestor running it with different overrides is allowed
    /// up to `MAX_ANCESTOR_INVOCATIONS_PER_TASK`, which lets a terminating
    /// `app:build -> app:build --flag` chain through while still bounding a
    /// recursion whose forwarded arguments grow on every hop.
    #[napi]
    pub fn register_task(
        &self,
        pid: u32,
        task_id: String,
        overrides_hash: String,
    ) -> anyhow::Result<Option<Vec<InvocationRecord>>> {
        Ok(self
            .inner
            .register_task(pid, task_id, overrides_hash)?
            .map(|chain| chain.into_iter().map(Into::into).collect()))
    }

    /// Remove a task invocation record after the task completes. Scoped to the
    /// registering process so that a sibling finishing the same task does not
    /// drop this process's record.
    #[napi]
    pub fn unregister_task(&self, pid: u32, task_id: String) -> anyhow::Result<()> {
        self.inner.unregister_task(pid, task_id)
    }

    /// Clean up stale invocations older than 1 day (handles PID recycling).
    #[napi]
    pub fn cleanup_stale(&self) -> anyhow::Result<()> {
        self.inner.cleanup_stale()
    }
}
