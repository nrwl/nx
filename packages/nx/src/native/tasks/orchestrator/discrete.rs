//! Discrete tasks: each runs once, on a worker slot, and exits

use super::*;

impl Orchestrator {
    pub(super) fn dispatch_discrete_worker(
        self: &Rc<Self>,
        do_not_skip_cache: bool,
        task: TaskIdx,
        group_id: usize,
        may_free_early: bool,
        is_last_task: bool,
    ) {
        let worker_id = self.workers.next_id(task, group_id, may_free_early);
        let this = Rc::clone(self);
        let worker = self.background.shared(async move {
            if let Err(e) = this
                .run_task_directly(do_not_skip_cache, task, group_id, is_last_task)
                .await
            {
                let _ = this
                    .handle_discrete_worker_failure(
                        do_not_skip_cache,
                        task,
                        group_id,
                        &e.to_string(),
                    )
                    .await;
            }
            if this.workers.finish(worker_id, task, may_free_early) {
                this.groups.open(group_id);
            }
            // The removal may satisfy the coordinator's exit condition
            this.release_threads();
        });
        self.workers.add(worker_id, worker);
    }

    /// Routes a worker failure through the normal failure path, once
    pub(super) async fn handle_discrete_worker_failure(
        self: &Rc<Self>,
        do_not_skip_cache: bool,
        task: TaskIdx,
        group_id: usize,
        message: &str,
    ) -> anyhow::Result<()> {
        if self.is_completed(task) {
            return Ok(());
        }
        let id = self.id(task);
        self.cache_state.forget_persisted(task);
        self.life_cycles
            .print_output(&id, TaskStatus::Failure, message)
            .await?;
        self.post_run_steps(
            &[TaskResult {
                task_id: id,
                status: TaskStatus::Failure,
                code: 1,
                terminal_output: Some(message.to_string()),
            }],
            do_not_skip_cache,
            group_id,
        )
        .await
    }

    /// Spawns and waits on a task's process, with no cache lookup
    pub async fn run_task_directly(
        self: &Rc<Self>,
        do_not_skip_cache: bool,
        task: TaskIdx,
        group_id: usize,
        is_last_task: bool,
    ) -> anyhow::Result<TaskResult> {
        self.processor.processed(task).await?;
        let id = self.id(task);

        let wait = self.readiness.wait_for_producers(task).await;
        // Skipped by a failed dependency's propagation while waiting
        let completed = self.runs.status(task);
        if let Some(status) = completed {
            return Ok(TaskResult {
                task_id: id,
                status,
                code: 1,
                terminal_output: Some(String::new()),
            });
        }
        match wait {
            Ok(()) => {}
            Err(ReadinessError::ProducerFailed(_)) => {
                self.skip_waiter(task, group_id).await?;
                return Ok(TaskResult {
                    task_id: id,
                    status: TaskStatus::Skipped,
                    code: 1,
                    terminal_output: Some(String::new()),
                });
            }
            Err(e) => {
                self.fail_task_before_start(task, group_id, e.message(), do_not_skip_cache)
                    .await?;
                return Ok(TaskResult {
                    task_id: id,
                    status: TaskStatus::Failure,
                    code: 1,
                    terminal_output: Some(e.message().to_string()),
                });
            }
        }

        let _in_run = self.runs.raise(task, |r| &mut r.in_run);
        self.run_discrete(do_not_skip_cache, task, group_id, is_last_task)
            .await
    }

    /// Whether `runTask` gives run-commands the pty when the TUI is off
    pub(super) fn is_last_task(&self) -> bool {
        !self.schedule.borrow().has_tasks() && !self.continuous.any_running()
    }

    async fn run_discrete(
        self: &Rc<Self>,
        do_not_skip_cache: bool,
        task: TaskIdx,
        group_id: usize,
        is_last_task: bool,
    ) -> anyhow::Result<TaskResult> {
        let id = self.id(task);
        let invocation_loop = self.loop_detector.detect(task);
        let url_env = self.readiness.ready_url_env(task);
        let hash = self.hash(task);
        let planned = self
            .launcher
            .plan_launch(task, hash.as_deref(), &url_env)
            .await;
        let start = async {
            // Here, so a stop counts it as running only once it is planned
            self.runs.start_running(task);
            self.pre_run_steps(&[task], group_id).await
        };
        let warnings = self.launcher.planned_warnings(&planned);
        let (running, outcome) = if invocation_loop.is_some()
            || planned.logged_command().is_some()
            || !warnings.is_empty()
        {
            // After `startTasks`, as `TaskOrchestrator` does these; a loop exits the host
            start.await?;
            if let Some(invocation_loop) = &invocation_loop {
                self.calls()
                    .report_invocation_loop(invocation_loop, &self.graph[task])
                    .await?;
            }
            if let Some(command) = planned.logged_command() {
                let line = launcher::logged_command(command, self.config.color_supported);
                self.calls().write_task_output(&line, false).await?;
            }
            for warning in &warnings {
                logger_warn(warning, self.config.color_supported);
            }
            let running = self.launch(task, planned, is_last_task);
            let outcome = self.results(task, &running).await;
            (running, outcome)
        } else {
            // Starts without awaiting `startTasks`; the host queue still runs it first
            let running = self.launch(task, planned, is_last_task);
            let (started, outcome) = futures::join!(start, self.results(task, &running));
            (running, started.and(outcome))
        };
        let outcome = outcome?;
        let stopping = self.runs.stop_running(task);
        let result = TaskResult {
            task_id: id,
            code: outcome.code,
            status: if stopping {
                TaskStatus::Stopped
            } else if outcome.code == 0 {
                TaskStatus::Success
            } else {
                TaskStatus::Failure
            },
            terminal_output: Some(outcome.terminal_output),
        };
        self.release_worker_slot(task);
        self.post_run_steps_after(
            std::slice::from_ref(&result),
            running.printed_by_host().then_some(result.task_id.as_str()),
            do_not_skip_cache,
            false,
            group_id,
        )
        .await?;
        Ok(result)
    }

    /// Lets the coordinator start another task while this one's post-run steps
    /// finish. JS starts handling them before the next task's calls, but they overlap.
    fn release_worker_slot(&self, task: TaskIdx) {
        let Some(group_id) = self.workers.free_slot(task) else {
            return;
        };
        self.groups.open(group_id);
        self.release_threads();
    }
}
