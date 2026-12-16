//! Stopping a run and cleaning up after it

use super::*;

impl Orchestrator {
    /// Marks the run stopped; running tasks are killed by `cleanup`
    pub fn request_stop(&self) -> bool {
        let mut st = self.state.borrow_mut();
        if st.stop_requested {
            return false;
        }
        st.stop_requested = true;
        drop(st);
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
        let existing = self.state.borrow().cleanup.clone();
        let cleanup = match existing {
            Some(cleanup) => cleanup,
            None => {
                let this = Rc::clone(self);
                let cleanup = self.shared(async move {
                    this.perform_cleanup().await.map_err(|e| format!("{:#}", e))
                });
                self.state.borrow_mut().cleanup = Some(cleanup.clone());
                cleanup
            }
        };
        cleanup.await.map_err(|e| anyhow!(e))
    }

    pub(super) async fn perform_cleanup(self: &Rc<Self>) -> anyhow::Result<()> {
        // Waiters must not sit out a probe once the run is stopping
        self.abort_all_readiness();
        let probes_stopped = self.continuous.stop_readiness_probes();

        let reason = if self.stop_requested() {
            StopReason::Interrupted
        } else {
            StopReason::Fulfilled
        };
        // Taken first: completing them stops unneeded continuous tasks, which
        // would kill these again
        let continuous: Vec<(TaskIdx, ContinuousEntry)> = {
            let mut st = self.state.borrow_mut();
            for stopping in st.workers.running_discrete.values_mut() {
                *stopping = true;
            }
            let mut continuous: Vec<(TaskIdx, ContinuousEntry)> =
                st.continuous.running_continuous.drain().collect();
            continuous.sort_unstable_by_key(|(_, entry)| entry.seq);
            continuous
        };
        let running: Vec<TaskIdx> = {
            let st = self.state.borrow();
            // A planned server is running before its entry exists
            let planned = st
                .continuous
                .continuous_runs
                .keys()
                .filter(|t| !continuous.iter().any(|(c, _)| c == *t));
            st.workers
                .running_discrete
                .keys()
                .chain(planned)
                .copied()
                .collect()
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
        let runs: Vec<SharedUnit> = self
            .state
            .borrow()
            .continuous
            .continuous_runs
            .values()
            .cloned()
            .collect();
        let _ = tokio::time::timeout(launcher::CLOSE_AFTER_KILL, join_all(runs)).await;
        // Lets endTasks finish before run() returns
        let exits: Vec<SharedUnit> = self
            .state
            .borrow()
            .workers
            .discrete_exit_handled
            .values()
            .cloned()
            .collect();
        join_all(exits).await;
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
