//! `SharedRunningTask`: a continuous task another nx process runs, and the
//! `running_tasks` table through which nx processes share them

use std::cell::{Cell, RefCell};
use std::rc::Rc;
use std::time::Duration;

use crate::native::tasks::graph::TaskIdx;
use crate::native::tasks::orchestrator::Orchestrator;
use crate::native::tasks::running_tasks_service::{RunningTasksService, TaskReadiness};

/// The `running_tasks` table, through which nx processes share continuous tasks
pub trait RunningTasksTable {
    /// Those of `ids` a live process has claimed
    fn running(&self, ids: &[String]) -> anyhow::Result<Vec<String>>;
    fn claim(&self, id: &str) -> anyhow::Result<()>;
    /// A no-op unless this process holds the claim
    fn release(&self, id: &str) -> anyhow::Result<()>;
    fn readiness(&self, id: &str) -> anyhow::Result<Option<TaskReadiness>>;
    fn publish(&self, id: &str, status: TaskReadiness, url: Option<&str>) -> anyhow::Result<()>;
    fn ready_url(&self, id: &str) -> anyhow::Result<Option<String>>;
}

impl RunningTasksTable for RefCell<RunningTasksService> {
    fn running(&self, ids: &[String]) -> anyhow::Result<Vec<String>> {
        self.borrow_mut().get_running_tasks(ids.to_vec())
    }
    fn claim(&self, id: &str) -> anyhow::Result<()> {
        self.borrow_mut().add_running_task(id.to_string())
    }
    fn release(&self, id: &str) -> anyhow::Result<()> {
        self.borrow().remove_running_task(id.to_string())
    }
    fn readiness(&self, id: &str) -> anyhow::Result<Option<TaskReadiness>> {
        self.borrow().get_task_readiness(id.to_string())
    }
    fn publish(&self, id: &str, status: TaskReadiness, url: Option<&str>) -> anyhow::Result<()> {
        self.borrow()
            .set_task_readiness(id.to_string(), status, url.map(str::to_string))
    }
    fn ready_url(&self, id: &str) -> anyhow::Result<Option<String>> {
        self.borrow().get_task_ready_url(id.to_string())
    }
}

impl Orchestrator {
    /// `SharedRunningTask`: it exits once its row is gone, or once detached
    pub(in crate::native::tasks::orchestrator) async fn watch_shared_task(
        self: &Rc<Self>,
        task: TaskIdx,
    ) -> anyhow::Result<()> {
        let id = self.id(task);
        tracing::info!("Waiting for {id} in another nx process");
        let detached = Rc::new(Cell::new(false));
        self.continuous.add_shared(task, Rc::clone(&detached));
        let this = Rc::clone(self);
        let watch = self.background.spawn(async move {
            let mut warned = false;
            loop {
                tokio::time::sleep(Duration::from_millis(100)).await;
                if detached.get() {
                    return;
                }
                match this.running_elsewhere(&id) {
                    Ok(true) => {}
                    Ok(false) => break,
                    // Kept polling, so a busy database recovers
                    Err(e) if !warned => {
                        warned = true;
                        tracing::debug!("Failed to watch {id}: {e:#}");
                    }
                    Err(_) => {}
                }
            }
            this.continuous.remove_shared(task);
            this.shared_task_exited(task).await;
        });
        self.continuous.shared_watches.borrow_mut().push(watch);
        Ok(())
    }

    /// `SharedRunningTask.kill`: the owner keeps running it. Its exit is
    /// handled after this returns, as JS's exit callbacks are.
    pub(in crate::native::tasks::orchestrator) fn detach_shared_task(
        self: &Rc<Self>,
        task: TaskIdx,
    ) -> bool {
        let Some(detached) = self.continuous.remove_shared(task) else {
            return false;
        };
        detached.set(true);
        let this = Rc::clone(self);
        let exited = self
            .background
            .spawn(async move { this.shared_task_exited(task).await });
        self.continuous.shared_watches.borrow_mut().push(exited);
        true
    }

    /// Once no shared task is watched, and each one's exit is handled. JS's
    /// `onExit` outlives `dispose()`, so the caller still hears it end.
    pub async fn shared_tasks_ended(&self) {
        loop {
            let watches = std::mem::take(&mut *self.continuous.shared_watches.borrow_mut());
            if watches.is_empty() {
                return;
            }
            for watch in watches {
                let _ = watch.await;
            }
        }
    }

    async fn shared_task_exited(self: &Rc<Self>, task: TaskIdx) {
        if let Err(e) = self.handle_continuous_task_exit(task, 0).await {
            tracing::debug!("Failed to handle the exit of {}: {e:#}", self.id(task));
        }
    }

    pub(in crate::native::tasks::orchestrator) fn running_elsewhere(
        &self,
        id: &str,
    ) -> anyhow::Result<bool> {
        let Some(running_tasks) = &self.running_tasks else {
            return Ok(false);
        };
        Ok(!running_tasks.running(&[id.to_string()])?.is_empty())
    }

    pub(in crate::native::tasks::orchestrator) fn claim_running(
        &self,
        id: &str,
    ) -> anyhow::Result<()> {
        self.running_tasks
            .as_ref()
            .map_or(Ok(()), |running_tasks| running_tasks.claim(id))
    }

    pub(in crate::native::tasks::orchestrator) fn release_running(&self, id: &str) {
        if let Some(Err(e)) = self
            .running_tasks
            .as_ref()
            .map(|running_tasks| running_tasks.release(id))
        {
            tracing::debug!("Failed to release {id}: {e:#}");
        }
    }
}
