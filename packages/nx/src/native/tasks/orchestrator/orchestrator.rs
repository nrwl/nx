//! Port of `TaskOrchestrator`: its run loop. Method names follow the JS ones
//! so the two can be read side by side.
//!
//! Runs on one thread, cooperatively: state only changes between awaits, as in
//! the JS event loop, so the JS invariants about what can interleave hold here.

use super::*;

pub struct Orchestrator {
    pub(super) host: Rc<dyn Host>,
    /// The TUI, JS's composite, then the Rust life cycles
    pub(super) life_cycles: Rc<CompositeLifeCycle>,
    pub(super) graph: Arc<IndexedTaskGraph>,
    pub(super) config: OrchestratorConfig,
    project_graph: Arc<HashingProjectGraph>,
    pub(super) statics: Rc<PerTask<TaskStatic>>,
    /// None where JS has no `RunningTasksService`
    pub(super) running_tasks: Option<Rc<dyn RunningTasksTable>>,
    pub(super) cache: Arc<dyn LocalCache>,
    /// Without one, the HTTP cache is reached through the host
    http_cache_source: Option<RemoteCacheSource>,
    /// Checks and records outputs, where the daemon is on
    pub(super) daemon: Option<Rc<dyn OutputsDaemon>>,
    pub(super) schedule: RefCell<TasksSchedule>,
    pub(super) launcher: Rc<TaskLauncher>,
    pub(super) continuous: ContinuousTasks,
    pub(super) readiness: Rc<ReadinessTracker>,
    pub(super) processor: Rc<TaskProcessor>,
    pub(super) loop_detector: TaskLoopDetector,
    pub(super) workers: Workers,
    pub(super) batches: Batches,
    pub(super) groups: Groups,
    pub(super) cache_state: CacheState,
    pub(super) runs: Rc<TaskRuns>,
    /// When the loops started and finished, for JS's `task-execution` measure
    execution: Cell<(Option<Instant>, Option<Instant>)>,
    pub(super) bailed: Cell<bool>,
    pub(super) stop_requested: Cell<bool>,
    /// The stop is a loop's error, which `run_loops` returns
    loop_failed: Cell<bool>,
    /// The first error that fails the run where it happened, such as a
    /// throwing `postRunSteps`, returned once the run ends
    run_error: RefCell<Option<anyhow::Error>>,
    pub(super) cleanup: RefCell<Option<SharedCleanup>>,
    wake: Notify,
    pub(super) stop: Notify,
    pub(super) background: Rc<BackgroundJobs>,
}

impl Orchestrator {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        host: Rc<dyn Host>,
        graph: Arc<IndexedTaskGraph>,
        config: OrchestratorConfig,
        project_graph: Arc<HashingProjectGraph>,
        statics: PerTask<TaskStatic>,
        tracker: Option<TaskInvocationTracker>,
        running_tasks: Option<Box<dyn RunningTasksTable>>,
        task_history: NxTaskHistory,
        cache: Arc<dyn LocalCache>,
        http_cache_source: Option<RemoteCacheSource>,
        hashing: Option<Arc<dyn TaskHashing>>,
        daemon: Option<Rc<dyn OutputsDaemon>>,
        life_cycles: Vec<Box<dyn LifeCycle>>,
    ) -> Rc<Self> {
        let life_cycles = Rc::new(CompositeLifeCycle::new(life_cycles));
        let schedule = TasksSchedule::new(
            Arc::clone(&graph),
            config.probed_producers.clone(),
            task_history,
        );
        let read_upfront = (config.envs_read_upfront.0.iter())
            .filter_map(|(id, env)| Some((graph.idx(id)?, Arc::clone(env))));
        let task_envs = TaskEnvs::new(config.workspace_root.clone(), config.process_env.clone())
            .with(read_upfront);
        let task_envs = Arc::new(task_envs);
        let statics = Rc::new(statics);
        let launch_config = LaunchConfig {
            pty_supported: config.pty_supported,
            tui_enabled: config.tui_enabled,
            color_supported: config.color_supported,
            notify_task_pids: config.notify_task_pids,
            process_env: config.process_env.clone(),
            tui: config.tui.clone(),
            task_processes: config.task_processes.clone(),
            live_pids: Arc::clone(&config.live_pids),
            do_not_skip_cache: config.do_not_skip_cache,
            capture_stderr: config.capture_stderr,
            workspace_root: config.workspace_root.clone(),
            initiating_tasks: config.initiating_tasks.clone(),
            initiating_project: config.initiating_project.clone(),
            exec_path: config.exec_path.clone(),
            fork_argv: config.fork_argv.clone(),
            fork_cwd: config.fork_cwd.clone(),
            batch_worker: config.batch_worker.clone(),
            ready_signal_socket: config.ready_signal_socket.clone(),
            ready_producers: config.ready_producers.clone(),
            producer_ready_whens: config.producer_ready_whens.clone(),
            waited_producers: config.waited_producers.clone(),
            ready_url_producers: config.ready_url_producers.clone(),
        };
        let runs = Rc::new(TaskRuns::new(graph.len()));
        let continuous = ContinuousTasks::new(Rc::clone(&runs));
        let readiness_config = ReadinessConfig {
            tui_enabled: config.tui_enabled,
            prints_task_output: config.prints_task_output,
            tui: config.tui.clone(),
            ready_producers: config.ready_producers.clone(),
        };
        let running_tasks: Option<Rc<dyn RunningTasksTable>> = running_tasks.map(Rc::from);
        let sources = PlanSources {
            project_graph: Arc::clone(&project_graph),
            statics: Rc::clone(&statics),
            cache: Arc::clone(&cache),
            task_envs: Arc::clone(&task_envs),
        };
        Rc::new_cyclic(|this: &std::rc::Weak<Self>| {
            let stopper = this.clone();
            let background = BackgroundJobs::new(move || {
                if let Some(o) = stopper.upgrade() {
                    o.request_stop();
                }
            });
            let processor = Rc::new(TaskProcessor::new(
                Rc::clone(&host),
                Rc::clone(&life_cycles),
                Arc::clone(&graph),
                Rc::clone(&statics),
                hashing,
                config.collect_task_inputs,
                config.skip_hash_details,
                task_envs,
                Rc::clone(&background),
            ));
            let launcher = Rc::new(TaskLauncher::new(
                Rc::clone(&host),
                Rc::clone(&life_cycles),
                Arc::clone(&graph),
                launch_config,
                sources,
                background.spawner(),
            ));
            let scheduler = this.clone();
            let stopping = this.clone();
            let readiness = ReadinessTracker::new(
                readiness_config,
                Arc::clone(&graph),
                Rc::clone(&runs),
                running_tasks.clone(),
                Rc::clone(&life_cycles),
                Rc::clone(&launcher),
                Rc::clone(&background),
                move |id, status| {
                    let Some(o) = scheduler.upgrade() else {
                        return;
                    };
                    let mut schedule = o.schedule.borrow_mut();
                    match status {
                        TaskReadiness::Pending => schedule.mark_readiness_pending(id),
                        TaskReadiness::Ready => schedule.mark_ready(id),
                        TaskReadiness::Failed => schedule.mark_readiness_failed(id),
                    }
                    drop(schedule);
                    if status != TaskReadiness::Pending {
                        o.release_threads();
                    }
                },
                move || {
                    stopping
                        .upgrade()
                        .is_some_and(|o| o.stop_requested() || o.bailed.get())
                },
            );
            Self {
                launcher,
                readiness,
                host,
                life_cycles,
                workers: Workers::default(),
                batches: Batches::default(),
                groups: Groups::new(config.parallel),
                cache_state: CacheState::default(),
                runs: Rc::clone(&runs),
                processor,
                loop_detector: TaskLoopDetector::new(
                    tracker,
                    Arc::clone(&graph),
                    Rc::clone(&statics),
                ),
                execution: Cell::default(),
                bailed: Cell::new(false),
                stop_requested: Cell::new(false),
                loop_failed: Cell::new(false),
                run_error: RefCell::default(),
                cleanup: RefCell::default(),
                schedule: RefCell::new(schedule),
                continuous,
                graph,
                config,
                project_graph,
                statics,
                running_tasks,
                cache,
                http_cache_source,
                daemon,
                wake: Notify::new(),
                stop: Notify::new(),
                background,
            }
        })
    }

    pub(super) fn calls(&self) -> HostCalls<'_> {
        HostCalls(&*self.host)
    }

    pub(super) fn id(&self, idx: TaskIdx) -> String {
        self.graph.id(idx).to_string()
    }

    pub(super) fn ids(&self, idxs: &[TaskIdx]) -> Vec<String> {
        idxs.iter().map(|&i| self.id(i)).collect()
    }

    pub fn task_idx(&self, id: &str) -> anyhow::Result<TaskIdx> {
        self.graph
            .idx(id)
            .ok_or_else(|| anyhow!("Task \"{}\" is not in the task graph", id))
    }

    pub(super) fn hash(&self, idx: TaskIdx) -> Option<String> {
        self.processor.hashes.get(idx)
    }

    pub(super) fn is_completed(&self, idx: TaskIdx) -> bool {
        self.runs.is_completed(idx)
    }

    /// Resolves once an in-flight batch has reported its results
    pub async fn running_batch_done(&self) {
        let batch = self.batches.running();
        if let Some(batch) = batch {
            batch.await;
        }
    }

    pub fn stop_requested(&self) -> bool {
        self.stop_requested.get()
    }

    /// Milliseconds since the loops started and since they finished
    pub fn execution_times(&self) -> Option<(f64, f64)> {
        let (Some(start), Some(end)) = self.execution.get() else {
            return None;
        };
        let ms = |at: Instant| at.elapsed().as_secs_f64() * 1000.0;
        Some((ms(start), ms(end)))
    }

    /// Each batch log `batchOutputAvailable` hears of: its batch and path
    pub fn take_batch_logs(&self) -> Vec<(String, String)> {
        self.batches.take_logs()
    }

    /// JS's `startCommand`, init, the loops until done or stopped, cleanup,
    /// then `end_command`. An end that throws wins over the run's error, as
    /// in JS's `finally`
    pub async fn run(self: &Rc<Self>) -> anyhow::Result<Option<CommandEnd>> {
        // `getThreadPoolSize`
        let discrete = self.config.parallel;
        let continuous = self.graph.tasks().filter(|t| t.is_continuous()).count();
        self.start_command(discrete + continuous, discrete).await?;
        let this = Rc::clone(self);
        let ran = self
            .background
            .spawn(async move { this.run_to_end(discrete, continuous).await })
            .await;
        // A panic the watcher has not reaped yet, `run_to_end`'s own included
        self.background.reap();
        let panic = self.background.panic();
        let ran = match panic {
            Some(message) => Err(anyhow::anyhow!("The task orchestrator panicked: {message}")),
            None => ran.expect("run_to_end ended"),
        };
        let ended = self.end_command().await?;
        ran.map(|()| ended)
    }

    async fn run_to_end(self: &Rc<Self>, discrete: usize, continuous: usize) -> anyhow::Result<()> {
        self.init().await?;
        let this = Rc::clone(self);
        // Spawned: a stop must not cancel a batch the coordinator awaits
        let mut loops = self
            .background
            .spawn(async move { this.run_loops(discrete, continuous).await });
        let stopped = tokio::select! {
            r = &mut loops => {
                match r {
                    Ok(Err(e)) => return Err(e),
                    // A panic, which `run()` reports
                    Err(_) => {
                        self.request_stop();
                    }
                    Ok(Ok(())) => {}
                }
                false
            }
            _ = self.stopped() => true,
        };
        if self.loop_failed.get() {
            // `run_loops` cleans up, waits for every loop, then fails
            return loops.await.unwrap_or_else(|_| Ok(()));
        }
        self.finish().await?;
        self.cleanup().await?;
        if stopped {
            // A batch reports its stopped tasks
            self.running_batch_done().await;
            // Bounded, so a loop that never ends cannot hang a stop
            if tokio::time::timeout(std::time::Duration::from_secs(2), loops)
                .await
                .is_err()
            {
                tracing::debug!("A task loop was still running 2s after the stop");
            }
        }
        self.run_error.take().map_or(Ok(()), Err)
    }

    /// Stops the run, which then fails with the first such error
    pub(super) fn fail_run(&self, e: &anyhow::Error) {
        self.run_error
            .borrow_mut()
            .get_or_insert_with(|| anyhow::anyhow!("{e:#}"));
        self.request_stop();
    }

    pub async fn start_command(&self, total: usize, discrete: usize) -> anyhow::Result<()> {
        self.life_cycles.start_command(total, discrete).await
    }

    pub async fn end_command(&self) -> anyhow::Result<Option<CommandEnd>> {
        self.life_cycles.end_command(&self.take_batch_logs()).await
    }

    /// The statuses `run()` resolves to, in completion order
    pub fn completed_tasks(&self) -> Vec<(String, TaskStatus)> {
        self.runs
            .in_order()
            .into_iter()
            .map(|(t, status)| (self.id(t), status))
            .collect()
    }

    fn batch_mode(&self) -> BatchMode {
        let env = std::env::var("NX_BATCH_MODE").ok();
        BatchMode {
            option: self.config.batch_option,
            env_enabled: env.as_deref() == Some("true"),
            env_disabled: env.as_deref() == Some("false"),
        }
    }

    /// Not those a cache round has yet to look up, which it schedules if hit
    pub fn process_all_scheduled_tasks(&self) {
        let scheduled: Vec<TaskIdx> = (self.schedule.borrow().scheduled_tasks().iter())
            .copied()
            .filter(|&t| self.is_cache_resolved(t, self.config.do_not_skip_cache))
            .collect();
        self.processor.process_tasks(&scheduled);
    }

    pub(super) async fn schedule_tasks(&self, idxs: &[TaskIdx]) -> anyhow::Result<()> {
        if idxs.is_empty() {
            return Ok(());
        }
        self.life_cycles.schedule_tasks(&self.ids(idxs)).await
    }

    /// `tasksSchedule.scheduleNextTasks()`, then logging any readiness holds
    pub(super) async fn schedule_next_tasks(&self) -> anyhow::Result<()> {
        let (holds, outside_holds) = {
            let mut holds = vec![];
            let mut outside_holds = vec![];
            let running_tasks = self.running_tasks.as_deref();
            let readiness_elsewhere = |id: &str| {
                running_tasks.and_then(|running_tasks| running_tasks.readiness(id).ok().flatten())
            };
            let mut oracle = StaticOracle {
                graph: &self.graph,
                project_graph: &self.project_graph,
                statics: &self.statics,
                readiness_elsewhere: &readiness_elsewhere,
                holds: &mut holds,
                outside_holds: &mut outside_holds,
            };
            self.schedule
                .borrow_mut()
                .schedule_next_tasks(self.batch_mode(), &mut oracle)?;
            (holds, outside_holds)
        };
        if !holds.is_empty() {
            self.readiness.log_holds(&holds).await?;
        }
        for producer in &outside_holds {
            self.readiness.watch_outside(producer);
        }
        Ok(())
    }

    // region init / run

    pub async fn init(self: &Rc<Self>) -> anyhow::Result<()> {
        self.loop_detector.cleanup_stale()?;
        let calls = self.calls();
        // `init` is polled first, so JS works on it while the query runs
        let (data, schedule) = futures::join!(calls.init(), async {
            self.schedule.borrow_mut().init(self.project_dependents())
        });
        let data = data?;
        schedule?;
        let remote = data
            .remote_cache
            .map(|kind| match (kind, &self.http_cache_source) {
                (RemoteCacheKind::Http, Some(source)) => source(),
                _ => Rc::new(JsRemoteCache(Rc::clone(&self.host))) as Remote,
            });
        if remote.is_none() && self.config.ci {
            let cache = Arc::clone(&self.cache);
            if !blocking(move || cache.files_in_sync()).await? {
                tracing::warn!(
                    "Unrecognized Cache Artifacts\n\nNx found unrecognized artifacts in the cache directory and will not be able to use them.\nNx can only restore artifacts it has metadata about.\nRead about this warning and how to address it here: https://nx.dev/troubleshooting/unknown-local-cache"
                );
            }
        }
        self.cache_state.set_remote(remote);
        self.schedule_next_tasks().await?;
        if self.config.tui_enabled {
            let timings = self.schedule.borrow().estimated_task_timings().clone();
            self.life_cycles.set_estimated_task_timings(&timings).await;
        }
        Ok(())
    }

    /// `run()` after `init()`, up to cleanup. The caller races it with a stop.
    pub async fn run_loops(
        self: &Rc<Self>,
        discrete: usize,
        continuous: usize,
    ) -> anyhow::Result<()> {
        self.groups.set_overflow_start(discrete + continuous);
        self.life_cycles.start_run(&self.graph, discrete);
        self.execution
            .set((Some(Instant::now()), self.execution.get().1));
        let this = Rc::clone(self);
        let coordinator = self.background.spawn(async move {
            this.execute_coordinator_loop(this.config.do_not_skip_cache, discrete)
                .await
        });
        let continuous_loops = (0..continuous).map(|_| {
            let this = Rc::clone(self);
            self.background
                .spawn(async move { this.execute_continuous_task_loop(continuous).await })
        });
        let mut loops: futures::stream::FuturesUnordered<_> = std::iter::once(coordinator)
            .chain(continuous_loops)
            .map(|rx| async move { rx.await.unwrap_or_else(|_| panic!("{AWAITED_PANIC}")) })
            .collect();
        // The first error stops the run, whose cleanup ends what the other
        // loops wait on, and is returned once they end
        let mut failed = None;
        while let Some(ended) = loops.next().await {
            if let (Err(e), None) = (ended, &failed) {
                self.loop_failed.set(true);
                self.request_stop();
                failed = Some(e);
                self.cleanup().await?;
            }
        }
        failed.map_or(Ok(()), Err)
    }

    pub async fn finish(self: &Rc<Self>) -> anyhow::Result<()> {
        self.execution
            .set((self.execution.get().0, Some(Instant::now())));
        if !self.stop_requested() {
            let cache = Arc::clone(&self.cache);
            blocking(move || cache.finish_run()).await?;
        }
        Ok(())
    }

    fn project_dependents(&self) -> HashMap<String, f64> {
        let projects = self.graph.tasks().map(|t| t.target.project.as_str());
        count_dependents(&self.project_graph, projects)
    }

    // endregion

    // region coordinator

    async fn execute_coordinator_loop(
        self: &Rc<Self>,
        do_not_skip_cache: bool,
        parallelism: usize,
    ) -> anyhow::Result<()> {
        loop {
            if self.stop_requested() {
                self.settle_cache_round().await;
                break;
            }
            // On bail, start nothing new but let running tasks finish
            if self.bailed.get() {
                join_all(self.workers.pending()).await;
                self.settle_cache_round().await;
                if self.stop_requested() {
                    break;
                }
                for idx in self.graph.indices() {
                    if !self.graph[idx].is_continuous() && !self.is_completed(idx) {
                        self.record_completed(idx, TaskStatus::Skipped);
                        if self.config.tui_enabled {
                            self.life_cycles
                                .set_task_status(&self.id(idx), TaskStatus::Skipped, None)
                                .await;
                        }
                    }
                }
                break;
            }

            self.schedule_after_readiness().await?;

            // 1. Hash before processing, so the cache lookup below sees hashes
            let unhashed = self.batch_hashable_tasks();
            if !unhashed.is_empty() {
                self.processor.hashes.request(&unhashed);
                let group_id = self.groups.close();
                let failed = self
                    .hash_or_fail_each(&unhashed, do_not_skip_cache, group_id)
                    .await;
                self.groups.open(group_id);
                failed?;
            }

            // 2. Look up cache hits beside the loop. A task waits for its
            // lookup; the rest are processed and dispatched meanwhile
            if do_not_skip_cache {
                self.start_cache_round();
            }

            // The awaits above may have outlasted a stop
            if self.stop_requested() {
                break;
            }

            // 3. Process the remaining scheduled tasks. Ones scheduled while
            // awaiting the steps above go back to step 1, or each hashes alone.
            if !self.batch_hashable_tasks().is_empty() {
                continue;
            }
            self.process_all_scheduled_tasks();

            // 4. Batches
            let batch = self.next_batch();
            if let Some(batch) = batch {
                let group_id = self.groups.close();
                let (batch_done, running_batch) = gate();
                self.batches.set_running(Some(running_batch));
                let tasks = batch.tasks.clone();
                let result = self
                    .apply_from_cache_or_run_batch(do_not_skip_cache, batch, group_id)
                    .await;
                self.batches.set_running(None);
                drop(batch_done);
                let failed = match result {
                    Ok(_) => Ok(()),
                    Err(e) => {
                        self.fail_unfinished(&tasks, group_id, &format!("{e:#}"))
                            .await
                    }
                };
                self.groups.open(group_id);
                failed?;
                continue;
            }

            if self.bailed.get() {
                continue;
            }

            // A round that failed fails the run before its tasks dispatch
            if let Some(e) = self.cache_state.take_round_error() {
                return Err(e);
            }

            // 5. Dispatch cache misses as individual workers
            if self.round_decides_last_task(do_not_skip_cache) {
                self.settle_cache_round().await;
                continue;
            }
            while self.workers.has_free_slot(parallelism) {
                let next = {
                    let graph = &self.graph;
                    let discrete = |t: TaskIdx| {
                        !graph[t].is_continuous() && self.is_cache_resolved(t, do_not_skip_cache)
                    };
                    self.schedule.borrow_mut().next_task(Some(&discrete))
                };
                let Some(task) = next else { break };
                let group_id = self.groups.close();
                // Its slot frees at exit only if completing it can't change what
                // starts next (no dependents, no bail) and tasks overlap anyway
                let may_free_early =
                    parallelism > 1 && !self.config.bail && !self.graph.has_dependents(task);
                // Read as it's dispatched: the schedule empties while it awaits
                let is_last_task = self.is_last_task();
                self.dispatch_discrete_worker(
                    do_not_skip_cache,
                    task,
                    group_id,
                    may_free_early,
                    is_last_task,
                );
            }

            // 6. Nothing left to dispatch and nothing in flight. A cache
            // round's tasks stay scheduled until it completes them
            if !self.schedule.borrow().has_tasks() && self.workers.none_pending() {
                break;
            }

            // 7. Wait for a worker to finish
            if self.readiness.settled() {
                continue;
            }
            self.wait_for_tasks().await;
        }
        Ok(())
    }

    /// Fails each of `tasks` not yet completed, without caching it
    async fn fail_unfinished(
        self: &Rc<Self>,
        tasks: &[TaskIdx],
        group_id: usize,
        message: &str,
    ) -> anyhow::Result<()> {
        for &t in tasks {
            if self.is_completed(t) {
                continue;
            }
            if self.runs.times(t).0.is_some() {
                self.handle_discrete_worker_failure(false, t, group_id, message)
                    .await?;
            } else {
                self.fail_task_before_start(t, group_id, message, false)
                    .await?;
            }
        }
        Ok(())
    }

    pub fn next_batch(&self) -> Option<BatchGraph> {
        self.schedule.borrow_mut().next_batch()
    }

    pub(super) async fn wait_for_tasks(&self) {
        self.wake.notified().await;
    }

    pub(super) fn release_threads(&self) {
        self.wake.notify_waiters();
    }

    /// A verdict releases tasks the schedule has not admitted yet
    pub(super) async fn schedule_after_readiness(&self) -> anyhow::Result<()> {
        if self.readiness.take_settled() {
            self.schedule_next_tasks_and_release_threads().await?;
        }
        Ok(())
    }

    // endregion

    // region stop

    /// Kills the task's processes, or detaches from it if another nx process runs it
    pub(super) async fn kill(
        self: &Rc<Self>,
        task: TaskIdx,
        signal: Option<&::napi::Either<String, i32>>,
    ) {
        match self.runs.running_task(task) {
            Some(running) => running.kill(signal).await,
            None => {
                self.detach_shared_task(task);
            }
        }
    }

    // endregion

    // region launch

    /// `TaskLauncher::launch`, kept where a kill finds it by the task's index
    pub(super) fn launch(
        self: &Rc<Self>,
        task: TaskIdx,
        planned: launcher::PlannedLaunch,
        is_last_task: bool,
    ) -> Rc<launcher::RunningTask> {
        let running = self.launcher.launch(task, planned, is_last_task);
        self.runs.keep_running_task(task, &running);
        running
    }

    /// Its outcome. A `readyWhen` match ends the run with commands still
    /// running, which a kill still reaches, as in `ParallelRunningTasks`
    pub(super) async fn results(
        &self,
        task: TaskIdx,
        running: &Rc<launcher::RunningTask>,
    ) -> anyhow::Result<host::RunOutcome> {
        let outcome = running.results().await;
        if !running.commands_left() {
            self.runs.forget_running_task(task, running);
        }
        outcome
    }

    // endregion
}
