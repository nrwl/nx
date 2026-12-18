//! Port of `TaskOrchestrator`: its run loop, and each task's pre- and post-run
//! steps. Method names follow the JS ones so the two can be read side by side.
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
    project_graph: Arc<ProjectGraph>,
    pub(super) statics: Rc<PerTask<TaskStatic>>,
    tracker: Option<TaskInvocationTracker>,
    /// None where JS has no `RunningTasksService`
    pub(super) rows: Option<Box<dyn TaskRows>>,
    pub(super) cache: Arc<dyn LocalCache>,
    /// Without one, the HTTP cache is reached through the host
    http_cache_source: Option<RemoteCacheSource>,
    /// Without one, every task hashes through the host
    pub(super) hashing: Option<Arc<dyn TaskHashing>>,
    /// Checks and records outputs, where the daemon is on
    pub(super) daemon: Option<Rc<dyn OutputsDaemon>>,
    task_envs: Arc<TaskEnvs>,
    pid: u32,
    pub(super) schedule: RefCell<TasksSchedule>,
    pub(super) launcher: Rc<TaskLauncher>,
    pub(super) continuous: ContinuousTasks,
    pub(super) hashes: TaskHashes,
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
    registered_invocations: RefCell<HashSet<TaskIdx>>,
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
        project_graph: Arc<ProjectGraph>,
        statics: PerTask<TaskStatic>,
        tracker: Option<TaskInvocationTracker>,
        rows: Option<Box<dyn TaskRows>>,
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
        let task_envs = TaskEnvs::new(config.workspace_root.clone(), config.process_env.clone());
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
        let continuous = ContinuousTasks::new(
            ContinuousConfig {
                tui_enabled: config.tui_enabled,
                prints_task_output: config.prints_task_output,
                tui: config.tui.clone(),
            },
            Rc::clone(&runs),
        );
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
            Self {
                launcher: Rc::new(TaskLauncher::new(
                    Rc::clone(&host),
                    Rc::clone(&life_cycles),
                    Arc::clone(&graph),
                    launch_config,
                    sources,
                    background.spawner(),
                )),
                host,
                life_cycles,
                workers: Workers::default(),
                batches: Batches::default(),
                groups: Groups::new(config.parallel),
                cache_state: CacheState::default(),
                runs: Rc::clone(&runs),
                hashes: TaskHashes::new(graph.tasks().map(|t| t.hash.clone()).collect()),
                execution: Cell::default(),
                bailed: Cell::new(false),
                stop_requested: Cell::new(false),
                loop_failed: Cell::new(false),
                run_error: RefCell::default(),
                registered_invocations: RefCell::default(),
                cleanup: RefCell::default(),
                schedule: RefCell::new(schedule),
                continuous,
                graph,
                config,
                project_graph,
                statics,
                tracker,
                rows,
                cache,
                http_cache_source,
                hashing,
                daemon,
                task_envs,
                pid: std::process::id(),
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

    pub fn set_hash(&self, idx: TaskIdx, hash: Option<String>) {
        self.hashes.set(idx, hash);
    }

    pub(super) fn hash(&self, idx: TaskIdx) -> Option<String> {
        self.hashes.get(idx)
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

    /// `tasksSchedule.scheduleNextTasks()`, then logging any readiness holds
    pub(super) async fn schedule_next_tasks(&self) -> anyhow::Result<()> {
        let holds = {
            let mut holds = vec![];
            let rows = self.rows.as_deref();
            let readiness_elsewhere =
                |id: &str| rows.and_then(|rows| rows.readiness(id).ok().flatten());
            let mut oracle = StaticOracle {
                graph: &self.graph,
                project_graph: &self.project_graph,
                statics: &self.statics,
                readiness_elsewhere: &readiness_elsewhere,
                holds: &mut holds,
            };
            self.schedule
                .borrow_mut()
                .schedule_next_tasks(self.batch_mode(), &mut oracle)?;
            holds
        };
        if !holds.is_empty() {
            self.continuous.log_readiness_holds(&holds).await?;
        }
        Ok(())
    }

    // region init / run

    pub async fn init(self: &Rc<Self>) -> anyhow::Result<()> {
        if let Some(tracker) = &self.tracker {
            tracker.cleanup_stale()?;
        }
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

    // endregion

    // region coordinator

    async fn execute_coordinator_loop(
        self: &Rc<Self>,
        do_not_skip_cache: bool,
        parallelism: usize,
    ) -> anyhow::Result<()> {
        loop {
            if self.stop_requested() {
                break;
            }
            // On bail, start nothing new but let running tasks finish
            if self.bailed.get() {
                join_all(self.workers.pending()).await;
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
                self.hashes.request(&unhashed);
                let group_id = self.groups.close();
                let failed = self
                    .hash_or_fail_each(&unhashed, do_not_skip_cache, group_id)
                    .await;
                self.groups.open(group_id);
                failed?;
            }

            // 2. Bulk-resolve cache hits before processing
            if do_not_skip_cache {
                if self.resolve_cached_tasks_bulk().await? {
                    continue;
                }
                if self.has_unresolved_cacheable_task() {
                    continue;
                }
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

            // 5. Dispatch cache misses as individual workers
            while self.workers.has_free_slot(parallelism) {
                let next = {
                    let graph = &self.graph;
                    let discrete = |t: TaskIdx| !graph[t].is_continuous();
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

            // 6. Nothing left to dispatch and nothing in flight
            if !self.schedule.borrow().has_tasks() && self.workers.none_pending() {
                break;
            }

            // 7. Wait for a worker to finish
            if self.continuous.readiness_settled() {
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
        if self.continuous.take_readiness_settled() {
            self.schedule_next_tasks_and_release_threads().await?;
        }
        Ok(())
    }

    // endregion

    // region processing

    fn project_dependents(&self) -> HashMap<String, f64> {
        let projects = self.graph.tasks().map(|t| t.target.project.as_str());
        count_dependents(&self.project_graph, projects)
    }

    pub fn process_all_scheduled_tasks(self: &Rc<Self>) {
        let scheduled = self.schedule.borrow().scheduled_tasks().to_vec();
        self.process_tasks(&scheduled);
    }

    /// A task's env, once `load_task_envs` read it
    pub(super) fn task_env(&self, task: TaskIdx) -> Result<Arc<task_env::TaskEnv>, String> {
        let missing = || Err(format!("No env was read for {}", self.id(task)));
        self.task_envs.get(task).unwrap_or_else(missing)
    }

    /// Reads the env of each task that has none yet, off this thread
    pub(super) async fn load_task_envs(&self, tasks: &[TaskIdx]) {
        let missing: Vec<(TaskIdx, DotEnvTarget)> = (self.task_envs.missing(tasks).into_iter())
            .map(|t| {
                let owner = self.statics[t].env_owner_target.as_ref();
                (t, DotEnvTarget::new(&self.graph[t], owner))
            })
            .collect();
        if missing.is_empty() {
            return;
        }
        let order: Vec<TaskIdx> = missing.iter().map(|(t, _)| *t).collect();
        let envs = Arc::clone(&self.task_envs);
        if let Err(e) = blocking(move || Ok(envs.load(missing))).await {
            for t in order {
                self.task_envs.record(t, Err(e.to_string()));
            }
        }
    }

    pub fn process_tasks(self: &Rc<Self>, tasks: &[TaskIdx]) {
        let pending: Vec<TaskIdx> = {
            let mut seen = HashSet::new();
            tasks
                .iter()
                .copied()
                .filter(|&t| !self.hashes.is_processed(t) && seen.insert(t))
                .collect()
        };
        if pending.is_empty() {
            return;
        }
        let this = Rc::clone(self);
        let tasks = pending.clone();
        // `processTask`: hashes a task that has no hash yet, then fires
        // `scheduleTask`. Each task's error, if any; `Shared` clones it per awaiter
        let batch = self.background.shared(async move {
            this.load_task_envs(&tasks).await;
            // JS's `processTask` would expand a failed env forever
            let ready: Vec<TaskIdx> = tasks
                .iter()
                .copied()
                .filter(|&t| this.task_env(t).is_ok())
                .collect();
            let unhashed: Vec<TaskIdx> = ready
                .iter()
                .copied()
                .filter(|&t| !this.hashes.is_hashed(t))
                .collect();
            let mut failed: HashMap<TaskIdx, String> = HashMap::new();
            if !unhashed.is_empty() {
                failed.extend(this.hash_failures(&unhashed, false).await);
            }
            let scheduled = ready.into_iter().filter(|t| !failed.contains_key(t));
            let scheduled = join_all(scheduled.map(|t| {
                let this = &this;
                async move { (t, this.schedule_tasks(&[t]).await) }
            }))
            .await;
            for (t, result) in scheduled {
                if let Err(e) = result {
                    failed.insert(t, e.to_string());
                }
            }
            Rc::new(failed)
        });
        for idx in pending {
            let this = Rc::clone(self);
            let batch = batch.clone();
            let processed = self.background.shared(async move {
                let failed = batch.await;
                // `processTask` reads the env before it hashes
                this.task_env(idx)?;
                if let Some(error) = failed.get(&idx) {
                    return Err(error.clone());
                }
                Ok(this.hash(idx))
            });
            self.hashes.set_processed(idx, processed);
        }
    }

    /// Awaits a task's `processTask`, if it was processed
    pub(super) async fn processed(&self, idx: TaskIdx) -> anyhow::Result<()> {
        let processed = self.hashes.processed(idx);
        if let Some(processed) = processed {
            processed.await.map_err(|e| anyhow!(e))?;
        }
        Ok(())
    }

    pub(super) fn detect_task_invocation_loop(&self, idx: TaskIdx) -> Option<Vec<String>> {
        let tracker = self.tracker.as_ref()?;
        if self.registered_invocations.borrow().contains(&idx) {
            return None;
        }
        // Loop detection is diagnostic only; a DB failure must not fail the run
        let chain = tracker
            .register_task(
                self.pid,
                self.id(idx),
                self.statics[idx].overrides_hash.clone(),
            )
            .ok()?;
        match chain {
            None => {
                self.registered_invocations.borrow_mut().insert(idx);
                None
            }
            Some(chain) => Some(chain.into_iter().map(|r| r.task_id).collect()),
        }
    }

    pub(super) async fn check_task_invocation_loop(&self, idx: TaskIdx) -> anyhow::Result<()> {
        if let Some(chain) = self.detect_task_invocation_loop(idx) {
            self.calls()
                .report_invocation_loop(&chain, &self.graph[idx])
                .await?;
        }
        Ok(())
    }

    pub(super) fn release_task_invocation(&self, idx: TaskIdx) {
        if !self.registered_invocations.borrow_mut().remove(&idx) {
            return;
        }
        if let Some(tracker) = &self.tracker {
            // Diagnostic only, like registration. A leftover row is swept as stale.
            let _ = tracker.unregister_task(self.pid, self.id(idx));
        }
    }

    // endregion

    // region cache

    pub(super) async fn schedule_tasks(&self, idxs: &[TaskIdx]) -> anyhow::Result<()> {
        if idxs.is_empty() {
            return Ok(());
        }
        self.life_cycles.schedule_tasks(&self.ids(idxs)).await
    }

    // endregion

    // region run steps

    /// Stamps each task's start and tells the life cycles, as `preRunSteps` does
    pub(in crate::native::tasks::orchestrator) async fn pre_run_steps(
        &self,
        tasks: &[TaskIdx],
        group_id: usize,
    ) -> anyhow::Result<()> {
        let now = now_ms();
        self.runs.stamp_start(tasks, now);
        let started: Vec<&Task> = tasks.iter().map(|&t| &self.graph[t]).collect();
        self.life_cycles.start_tasks(&started, group_id, now).await
    }

    /// Tells the life cycles `end` ended. `outputs`: where each one's terminal
    /// output is, as JS's `endTasks` gets it
    async fn end_tasks(
        &self,
        end: &[TaskResult],
        outputs: &[TaskResult],
        shown: &[Printed<'_>],
        group_id: usize,
        js: JsEnd<'_>,
    ) -> anyhow::Result<()> {
        let outputs: HashMap<&str, &str> = outputs
            .iter()
            .filter_map(|r| Some((r.task_id.as_str(), r.terminal_output.as_deref()?)))
            .collect();
        let hashes: Vec<(TaskIdx, Option<String>)> = end
            .iter()
            .map(|r| {
                let t = self.graph.idx(&r.task_id).expect("result of a graph task");
                (t, self.hash(t))
            })
            .collect();
        let ended: Vec<EndedTask> = end
            .iter()
            .zip(&hashes)
            .map(|(r, (t, hash))| {
                let (start_time, end_time) = self.runs.times(*t);
                EndedTask {
                    task: &self.graph[*t],
                    status: r.status,
                    code: r.code,
                    hash: hash.as_deref(),
                    start_time,
                    end_time,
                    terminal_output: outputs.get(r.task_id.as_str()).copied(),
                }
            })
            .collect();
        self.life_cycles
            .end_tasks(&TasksEnded {
                ended: &ended,
                shown,
                group_id,
                now: now_ms(),
                js,
            })
            .await
    }

    pub(in crate::native::tasks::orchestrator) async fn post_run_steps(
        self: &Rc<Self>,
        results: &[TaskResult],
        should_cache: bool,
        group_id: usize,
    ) -> anyhow::Result<()> {
        self.post_run_steps_after(results, None, should_cache, false, group_id)
            .await
    }

    /// `exited`: a planned task whose output the host prints first.
    /// `replayed`: the results are cache hits, whose output it prints first.
    pub(super) async fn post_run_steps_after(
        self: &Rc<Self>,
        results: &[TaskResult],
        exited: Option<&str>,
        should_cache: bool,
        replayed: bool,
        group_id: usize,
    ) -> anyhow::Result<()> {
        let ended_at = now_ms();
        // A streamed task's output is already on screen
        let exited = exited.filter(|id| {
            self.graph
                .idx(id)
                .is_some_and(|t| !self.statics[t].stream_output)
        });
        for r in results {
            let t = self.graph.idx(&r.task_id).expect("result of a graph task");
            self.runs.stamp_end(t, ended_at);
        }
        let stop = self.stop_requested();
        let to_cache = if should_cache && !stop {
            self.results_to_cache(results)
        } else {
            vec![]
        };
        // What the daemon records: not outputs it already matched
        let recorded = |r: &TaskResult| {
            let t = self.graph.idx(&r.task_id).expect("result of a graph task");
            self.daemon.is_some()
                && !stop
                && !self.graph[t].outputs.is_empty()
                && r.status != TaskStatus::LocalCacheKeptExisting
        };
        // Printed as the task exits, as TaskOrchestrator does, not after its
        // cache write or the daemon's record
        let print_first = exited.filter(|_| !to_cache.is_empty() || results.iter().any(recorded));
        let print = async {
            let Some(id) = print_first else {
                return Ok(());
            };
            let result = results.iter().find(|r| r.task_id == id);
            let result = result.expect("the exited task's result");
            let output = result.terminal_output.as_deref().unwrap_or_default();
            self.print_planned_output(&result.task_id, result.code, output)
                .await
        };
        let (printed, cached) = futures::join!(print, self.cache_results(&to_cache));
        printed?;
        let cached = cached.unwrap_or_else(|e| {
            warn_not_stored(results, e);
            vec![]
        });
        let exited = exited.filter(|_| print_first.is_none());
        let mut print: Vec<PrintedTask> = vec![];
        if replayed {
            print.extend(results.iter().map(|r| PrintedTask {
                task_id: &r.task_id,
                status: r.status,
            }));
        }
        if let Some(r) = exited.and_then(|id| results.iter().find(|r| r.task_id == id)) {
            print.push(PrintedTask {
                task_id: &r.task_id,
                status: planned_status(r.code),
            });
        }

        let record: Vec<TaskOutputs> = {
            let mut record = vec![];
            for r in results {
                let t = self.graph.idx(&r.task_id).expect("result of a graph task");
                let files = self.cache_state.take_output_files(t);
                if recorded(r) {
                    let Some(hash) = self.hashes.get(t) else {
                        anyhow::bail!("Task {} has not been hashed", r.task_id);
                    };
                    record.push(TaskOutputs {
                        outputs: self.graph[t].outputs.clone(),
                        hash,
                        files,
                    });
                }
            }
            record
        };
        let mut end = self.results_to_report(results.iter());
        // `results` already carries the output
        for r in &mut end {
            r.terminal_output = None;
        }
        let ending: Vec<TaskIdx> = end
            .iter()
            .map(|r| self.graph.idx(&r.task_id).expect("result of a graph task"))
            .collect();
        self.runs.start_ending(&ending);
        let with_display: Vec<_> = results.iter().map(|r| (r.clone(), None)).collect();
        let statuses = self.status_updates(&with_display);
        let times = self.take_reported_times(&end);
        // Each failure here warns: the tasks still complete
        if let Err(e) = self.persist_terminal_outputs(results, &cached).await {
            warn_not_stored(results, e);
        }
        if let Err(e) = self.finish_puts(&cached).await {
            warn_not_stored(results, e);
        }
        // Recorded before `endTasks`, as `postRunSteps` does
        if let Some(daemon) = self.daemon.as_ref().filter(|_| !record.is_empty())
            && let Err(e) = daemon.record_outputs(record).await
        {
            warn_not_stored(results, e);
        }
        // In the order `postRunSteps` calls JS's hooks
        let shown: Vec<Printed> = print
            .iter()
            .map(|p| {
                let result = results.iter().find(|r| r.task_id == p.task_id);
                let output = result.and_then(|r| r.terminal_output.as_deref());
                Printed {
                    task_id: p.task_id,
                    status: p.status,
                    terminal_output: output.unwrap_or_default(),
                }
            })
            .collect();
        let steps = PostRun {
            results,
            print: &print,
            ended_at,
            end: &end,
            times: &times,
            group_id,
        };
        let posted = self
            .end_tasks(&end, results, &shown, group_id, JsEnd::PostRun(steps))
            .await;
        // Once JS has ended the tasks, as `endTasks` showed them
        self.life_cycles.set_task_statuses(&statuses).await;
        // The tasks complete even when JS failed the run, so nothing waits on them
        let completed = self.complete_tasks(with_display, group_id, true).await;
        self.runs.finish_ending(&ending);
        if let Err(e) = &posted {
            self.fail_run(e);
        }
        posted?;
        completed?;
        self.clean_up_unneeded_continuous_tasks();
        self.schedule_next_tasks_and_release_threads().await
    }

    pub(in crate::native::tasks::orchestrator) async fn schedule_next_tasks_and_release_threads(
        &self,
    ) -> anyhow::Result<()> {
        if !self.stop_requested() {
            self.schedule_next_tasks().await?;
        }
        self.release_threads();
        Ok(())
    }

    pub(super) fn record_completed(&self, idx: TaskIdx, status: TaskStatus) {
        self.runs.record(idx, status);
    }

    pub(in crate::native::tasks::orchestrator) async fn complete(
        self: &Rc<Self>,
        results: &[TaskResult],
        group_id: usize,
    ) -> anyhow::Result<()> {
        let with_display: Vec<(TaskResult, Option<TuiTaskStatus>)> =
            results.iter().map(|r| (r.clone(), None)).collect();
        self.complete_with_display(with_display, group_id).await
    }

    pub(in crate::native::tasks::orchestrator) async fn complete_with_display(
        self: &Rc<Self>,
        results: Vec<(TaskResult, Option<TuiTaskStatus>)>,
        group_id: usize,
    ) -> anyhow::Result<()> {
        self.complete_tasks(results, group_id, false).await?;
        self.clean_up_unneeded_continuous_tasks();
        Ok(())
    }

    fn take_reported_times(&self, results: &[TaskResult]) -> Vec<TaskTimes> {
        results
            .iter()
            .filter_map(|r| {
                let (start_time, end_time) =
                    self.runs.take_reported(self.graph.idx(&r.task_id)?)?;
                Some(TaskTimes {
                    task_id: r.task_id.clone(),
                    start_time,
                    end_time,
                })
            })
            .collect()
    }

    /// `printTaskTerminalOutput` for a planned task that did not stream, as
    /// `TaskOrchestrator` prints it once the task exits
    pub(in crate::native::tasks::orchestrator) async fn print_planned_output(
        &self,
        task_id: &str,
        code: i32,
        output: &str,
    ) -> anyhow::Result<()> {
        self.life_cycles
            .print_output(task_id, planned_status(code), output)
            .await
    }

    /// Results `endTasks` reports: not yet completed and not skipped
    pub(super) fn results_to_report<'a>(
        &self,
        results: impl Iterator<Item = &'a TaskResult>,
    ) -> Vec<TaskResult> {
        results
            .filter(|r| {
                let t = self.graph.idx(&r.task_id).expect("result of a graph task");
                !self.is_completed(t) && r.status != TaskStatus::Skipped
            })
            .map(|r| TaskResult {
                code: r.status.code(),
                ..r.clone()
            })
            .collect()
    }

    /// The TUI statuses `complete_tasks` sets: one per task not yet completed
    pub(super) fn status_updates(
        &self,
        results: &[(TaskResult, Option<TuiTaskStatus>)],
    ) -> Vec<StatusUpdate> {
        if !self.config.tui_enabled {
            return vec![];
        }
        let mut seen = HashSet::new();
        results
            .iter()
            .filter(|(r, _)| {
                let t = self.graph.idx(&r.task_id).expect("result of a graph task");
                !self.is_completed(t) && seen.insert(t)
            })
            .map(|(r, display)| StatusUpdate {
                task_id: r.task_id.clone(),
                status: r.status,
                display: *display,
            })
            .collect()
    }

    /// `reported`: the caller already ended these and set their statuses
    pub(super) async fn complete_tasks(
        self: &Rc<Self>,
        mut results: Vec<(TaskResult, Option<TuiTaskStatus>)>,
        group_id: usize,
        mut reported: bool,
    ) -> anyhow::Result<()> {
        loop {
            if !std::mem::take(&mut reported) {
                let statuses = self.status_updates(&results);
                let to_report = self.results_to_report(results.iter().map(|(r, _)| r));
                if !to_report.is_empty() {
                    let times = self.take_reported_times(&to_report);
                    let js = JsEnd::EndTasks {
                        results: &to_report,
                        times: &times,
                    };
                    self.end_tasks(&to_report, &to_report, &[], group_id, js)
                        .await?;
                }
                self.life_cycles.set_task_statuses(&statuses).await;
            }

            let idxs: Vec<TaskIdx> = results
                .iter()
                .map(|(r, _)| self.graph.idx(&r.task_id).expect("result of a graph task"))
                .collect();
            self.schedule.borrow_mut().complete(&idxs);

            let mut skip: Vec<(TaskResult, Option<TuiTaskStatus>)> = vec![];
            for ((result, _), &t) in results.iter().zip(&idxs) {
                if self.is_completed(t) {
                    continue;
                }
                self.record_completed(t, result.status);
                self.release_task_invocation(t);
                if result.status.is_failure_like() {
                    if self.config.bail {
                        // Only the tasks already running finish
                        self.bailed.set(true);
                        self.abort_all_readiness();
                    } else {
                        for dependent in self.graph.dependents(t) {
                            // A running task's own exit sets its status
                            if self.runs.is_running(dependent)
                                || self.runs.is_ending(dependent)
                                || self.continuous.is_running(dependent)
                            {
                                continue;
                            }
                            skip.push((
                                TaskResult {
                                    task_id: self.id(dependent),
                                    status: TaskStatus::Skipped,
                                    code: 1,
                                    terminal_output: None,
                                },
                                None,
                            ));
                        }
                    }
                }
            }
            if skip.is_empty() {
                return Ok(());
            }
            results = skip;
        }
    }

    // endregion

    // region life cycle

    /// Stamps the end of a task Rust stopped, which JS hears with `endTasks`
    pub(super) fn stamp_stopped_at(&self, task: TaskIdx) {
        self.runs.stamp_stopped(task, now_ms());
    }

    /// `getPrintableCommandArgsForTask(task).join(' ')`, without the overrides
    /// where JS could not read them
    pub(super) fn printed_command(&self, task: TaskIdx) -> String {
        let t = &self.graph[task];
        let json = self.statics[task].fork_message.as_deref();
        json.and_then(|json| printable_command(t, json))
            .unwrap_or_else(|| format!("run {}:{}", t.target.project, t.target.target))
    }

    /// A batch worker's times for a task, which JS's `Task` gets at `endTasks`
    pub(super) fn set_times(&self, task: TaskIdx, start: Option<f64>, end: Option<f64>) {
        self.runs.set_reported(task, start, end);
    }

    // endregion

    // region stop

    pub(super) async fn kill(self: &Rc<Self>, idx: TaskIdx) {
        if !self.launcher.kill_spawned(idx, None).await {
            self.detach_shared_task(idx);
        }
    }

    // endregion
}

fn warn_not_stored(results: &[TaskResult], e: anyhow::Error) {
    let ids: Vec<&str> = results.iter().map(|r| r.task_id.as_str()).collect();
    tracing::warn!("Could not store the results of {}\n\n{e:#}", ids.join(", "));
}

/// How the host prints a planned task's output
fn planned_status(code: i32) -> TaskStatus {
    match code {
        0 => TaskStatus::Success,
        _ => TaskStatus::Failure,
    }
}
