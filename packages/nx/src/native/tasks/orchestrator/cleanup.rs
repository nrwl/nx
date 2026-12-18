//! Stopping a run and cleaning up after it

use super::*;

impl Orchestrator {
    /// Marks the run stopped; running tasks are killed by `cleanup`
    pub fn request_stop(&self) -> bool {
        if self.stop_requested.replace(true) {
            return false;
        }
        self.stop.notify_waiters();
        self.release_threads();
        true
    }

    /// Resolves once a stop is requested
    pub async fn stopped(&self) {
        while !self.stop_requested() {
            self.stop.notified().await;
        }
    }

    /// Once per run, whether a signal or the end of `run()` asks first
    pub async fn cleanup(self: &Rc<Self>) -> anyhow::Result<()> {
        let existing = self.cleanup.borrow().clone();
        let cleanup = match existing {
            Some(cleanup) => cleanup,
            None => {
                let this = Rc::clone(self);
                let cleanup = self.background.shared(async move {
                    this.perform_cleanup().await.map_err(|e| format!("{:#}", e))
                });
                *self.cleanup.borrow_mut() = Some(cleanup.clone());
                cleanup
            }
        };
        cleanup.await.map_err(|e| anyhow!(e))
    }

    pub(super) async fn perform_cleanup(self: &Rc<Self>) -> anyhow::Result<()> {
        // Waiters must not sit out a probe once the run is stopping
        self.abort_all_readiness();
        let probes_stopped = self.continuous.stop_readiness_probes(&self.launcher);

        let reason = if self.stop_requested() {
            StopReason::Interrupted
        } else {
            StopReason::Fulfilled
        };
        // Taken first: completing them stops unneeded continuous tasks, which
        // would kill these again
        let continuous: Vec<(TaskIdx, ContinuousEntry)> = {
            self.runs.mark_all_stopping();
            self.continuous.drain_running()
        };
        let running: Vec<TaskIdx> = {
            // A planned server is running before its entry exists
            let planned = self
                .continuous
                .run_tasks()
                .into_iter()
                .filter(|t| !continuous.iter().any(|(c, _)| c == t));
            self.runs.running().into_iter().chain(planned).collect()
        };

        // Completed here: an exit may never come while a grandchild holds the pty
        for (task, entry) in &continuous {
            self.complete_continuous_task(
                *task,
                entry.group_id,
                entry.owns_running_tasks_service,
                reason,
            )
            .await?;
        }

        futures::join!(
            probes_stopped,
            join_all(
                continuous
                    .iter()
                    .map(|(t, _)| *t)
                    .chain(running.iter().copied())
                    .map(|t| self.kill(t))
            ),
            self.kill_batch_workers()
        );
        // Killed above; their exits leave their output, unless a grandchild
        // holds the pty open
        let runs: Vec<SharedUnit> = self.continuous.runs();
        let _ = tokio::time::timeout(launcher::CLOSE_AFTER_KILL, join_all(runs)).await;
        // Lets endTasks finish before run() returns
        self.runs.wait_until_none(|r| r.in_run > 0).await;
        Ok(())
    }

    /// `BatchProcess.kill` for every worker, as `ForkedProcessTaskRunner.cleanup`
    pub(super) async fn kill_batch_workers(&self) {
        let pids = self.launcher.batch_pids();
        join_all(pids.into_iter().map(|pid| {
            crate::native::pseudo_terminal::process_killer::kill_process_tree_graceful(
                pid as i32, None, None,
            )
        }))
        .await;
    }
}
