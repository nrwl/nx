//! Acting on readiness verdicts: failing a producer, skipping its waiters

use super::*;

impl Orchestrator {
    /// A probe's verdict, reported by the host
    pub async fn readiness_verdict(
        self: &Rc<Self>,
        task: TaskIdx,
        verdict: ProbeVerdict,
    ) -> anyhow::Result<()> {
        if self.readiness.is_closed(task) {
            return Ok(());
        }
        let id = self.id(task);
        match verdict {
            ProbeVerdict::Ready { url } => {
                if let Some(url) = &url {
                    self.readiness
                        .ready_urls
                        .borrow_mut()
                        .insert(id.clone(), url.clone());
                }
                self.readiness
                    .record(task, TaskReadiness::Ready, url.as_deref())
                    .await?;
                self.readiness.settle(task, Ok(()));
            }
            ProbeVerdict::Failed { message, not_ready } => {
                self.readiness
                    .record(task, TaskReadiness::Failed, None)
                    .await?;
                let e = if not_ready {
                    ReadinessError::NotReady(message)
                } else {
                    ReadinessError::Other(message)
                };
                self.fail_readiness(task, e).await?;
            }
        }
        Ok(())
    }

    /// A verdict against a producer something in this run waits for fails
    /// the producer, and the skip propagation covers the waiters
    pub(super) async fn fail_readiness(
        self: &Rc<Self>,
        task: TaskIdx,
        e: ReadinessError,
    ) -> anyhow::Result<()> {
        let id = self.id(task);
        let group_id = self.continuous.running_group(task);
        let fails_producer =
            !matches!(e, ReadinessError::NotReady(_)) && self.config.waited_producers.contains(&id);
        match group_id {
            Some(group_id) if fails_producer => {
                self.readiness.print_message(&id, e.message()).await?;
                let reason = e.message().to_string();
                self.runs
                    .write(task, |r| r.readiness_failure = Some(reason));
                // Held until the failure completes, which the exit waits for
                let failing = self.runs.raise(task, |r| &mut r.readiness_failing);
                let this = Rc::clone(self);
                let message = e.message().to_string();
                let task_id = id.clone();
                let completion = self.background.shared(async move {
                    let _failing = failing;
                    let _ = this
                        .complete(
                            &[TaskResult {
                                task_id,
                                status: TaskStatus::Failure,
                                code: 1,
                                terminal_output: Some(message),
                            }],
                            group_id,
                        )
                        .await;
                });
                completion.await;
            }
            _ => {
                if verbose() {
                    tracing::error!("{}", e.message());
                }
            }
        }
        self.readiness.settle(task, Err(e));
        Ok(())
    }

    /// The producer is outside this graph, so no skip reaches the waiter
    pub(in crate::native::tasks::orchestrator) async fn skip_waiter(
        self: &Rc<Self>,
        task: TaskIdx,
        group_id: usize,
    ) -> anyhow::Result<()> {
        if !self.is_completed(task) {
            self.complete(
                &[TaskResult {
                    task_id: self.id(task),
                    status: TaskStatus::Skipped,
                    code: 1,
                    terminal_output: None,
                }],
                group_id,
            )
            .await?;
        }
        Ok(())
    }

    /// Starts the task's probe, unless the run is stopping
    pub(super) fn spawn_probe(
        self: &Rc<Self>,
        task: TaskIdx,
        ready_when: NormalizedReadyWhen,
        handle: &Rc<SpawnedTask>,
    ) {
        if self.stop_requested() || self.cleanup.borrow().is_some() {
            return;
        }
        let this = Rc::clone(self);
        self.readiness
            .spawn_probe(task, ready_when, handle, move |verdict| {
                async move {
                    if let Err(e) = this.readiness_verdict(task, verdict).await {
                        let id = this.id(task);
                        tracing::debug!("Failed to report the readiness of {id}: {e:#}");
                    }
                }
                .boxed_local()
            });
    }

    /// `failTaskBeforeStart`
    pub(in crate::native::tasks::orchestrator) async fn fail_task_before_start(
        self: &Rc<Self>,
        task: TaskIdx,
        group_id: usize,
        message: &str,
        do_not_skip_cache: bool,
    ) -> anyhow::Result<StartOutcome> {
        self.readiness.abort(task, "failed");
        // Already skipped by a failed dependency's propagation
        if !self.is_completed(task) {
            // Life cycles pair endTasks with startTasks
            self.pre_run_steps(&[task], group_id).await?;
            self.handle_discrete_worker_failure(do_not_skip_cache, task, group_id, message)
                .await?;
        }
        Ok(StartOutcome::Noop(message.to_string()))
    }
}
