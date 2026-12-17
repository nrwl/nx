//! Port of `TaskOrchestrator`'s run loop. Method names follow the JS ones so
//! the two can be read side by side.
//!
//! Runs on one thread, cooperatively: state only changes between awaits, as in
//! the JS event loop, so the JS invariants about what can interleave hold here.

use super::*;

pub struct Orchestrator {
    pub(super) host: Rc<dyn Host>,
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
    /// Everything `spawn_task` started, which `watch_tasks` drains
    tasks: RefCell<tokio::task::JoinSet<()>>,
    /// Wakes `watch_tasks` when the set gains a task
    spawned: Rc<Notify>,
    watching: Cell<bool>,
    /// The first panic among the spawned tasks
    pub(super) panic: RefCell<Option<String>>,
}

pub(super) const AWAITED_PANIC: &str = "a task it awaited panicked";

pub(crate) fn panic_message(payload: &(dyn std::any::Any + Send)) -> String {
    payload
        .downcast_ref::<&str>()
        .map(|s| s.to_string())
        .or_else(|| payload.downcast_ref::<String>().cloned())
        .unwrap_or_else(|| "unknown panic".to_string())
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
    ) -> Rc<Self> {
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
        Rc::new_cyclic(|this| Self {
            launcher: Rc::new(TaskLauncher::new(
                Rc::clone(&host),
                Arc::clone(&graph),
                launch_config,
                sources,
                Self::spawner(this.clone()),
            )),
            host,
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
            tasks: RefCell::default(),
            spawned: Rc::default(),
            watching: Cell::new(false),
            panic: RefCell::default(),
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

    /// Runs `f` on the orchestrator thread whether or not anything awaits it,
    /// like a promise. A panic stops the run, and `run()` rejects with it.
    pub(crate) fn spawn_task<T: 'static>(
        self: &Rc<Self>,
        f: impl std::future::Future<Output = T> + 'static,
    ) -> tokio::sync::oneshot::Receiver<T> {
        if !self.watching.replace(true) {
            tokio::task::spawn_local(Self::watch_tasks(
                Rc::downgrade(self),
                Rc::clone(&self.spawned),
            ));
        }
        let (tx, rx) = tokio::sync::oneshot::channel();
        // Boxed, so tokio's task code is compiled once and not per future
        let task = async move {
            let _ = tx.send(f.await);
        }
        .boxed_local();
        self.tasks.borrow_mut().spawn_local(task);
        self.spawned.notify_one();
        rx
    }

    /// `spawn_task`, for a part that holds no orchestrator
    fn spawner(this: std::rc::Weak<Self>) -> launcher::Spawn {
        Box::new(move |task| {
            if let Some(this) = this.upgrade() {
                drop(this.spawn_task(task));
            }
        })
    }

    /// `spawn_task`, awaitable many times. Awaiters panic too, after the task,
    /// so `run()` sees the task's own message first.
    pub(super) fn shared<T: Clone + 'static>(
        self: &Rc<Self>,
        f: impl std::future::Future<Output = T> + 'static,
    ) -> Shared<LocalBoxFuture<'static, T>> {
        let rx = self.spawn_task(f);
        async move { rx.await.unwrap_or_else(|_| panic!("{AWAITED_PANIC}")) }
            .boxed_local()
            .shared()
    }

    /// Reaps spawned tasks, in or out of a run; a panic stops the run. The
    /// set yields tasks in the order they end. Weak, so it ends with the
    /// orchestrator.
    async fn watch_tasks(this: std::rc::Weak<Self>, spawned: Rc<Notify>) {
        loop {
            let ended = std::future::poll_fn(|cx| match this.upgrade() {
                None => std::task::Poll::Ready(None),
                Some(o) => {
                    let ended = o.tasks.borrow_mut().poll_join_next(cx);
                    ended.map(Some)
                }
            })
            .await;
            match ended {
                None => return,
                Some(Some(ended)) => match this.upgrade() {
                    Some(o) => o.reaped(ended),
                    None => return,
                },
                Some(None) => spawned.notified().await,
            }
        }
    }

    /// Reaps the tasks that already ended
    pub(super) fn reap_tasks(&self) {
        while let Some(ended) = self.tasks.borrow_mut().try_join_next() {
            self.reaped(ended);
        }
    }

    fn reaped(&self, ended: Result<(), tokio::task::JoinError>) {
        if let Err(e) = ended
            && e.is_panic()
        {
            let message = panic_message(&*e.into_panic());
            self.panic.borrow_mut().get_or_insert(message);
            self.request_stop();
        }
    }

    /// A job's panic, which stops the run. An awaiter's message gives way to
    /// the spawned task's, and is not recorded, so `run()` still sees the task's.
    pub(crate) fn job_panicked(&self, message: String) -> String {
        self.reap_tasks();
        self.request_stop();
        if message == AWAITED_PANIC {
            return self.panic.borrow().clone().unwrap_or(message);
        }
        self.panic.borrow_mut().get_or_insert(message.clone());
        message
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
            .spawn_task(async move { this.run_to_end(discrete, continuous).await })
            .await;
        // A panic the watcher has not reaped yet, `run_to_end`'s own included
        self.reap_tasks();
        let panic = self.panic.borrow().clone();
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
        let mut loops = self.spawn_task(async move { this.run_loops(discrete, continuous).await });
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

    /// The TUI's `startCommand`, JS's, then the Rust life cycles'
    pub async fn start_command(&self, total: usize, discrete: usize) -> anyhow::Result<()> {
        let calls = self.calls();
        calls.tell_tui(Display::CommandStarted(total)).await;
        if let Err(e) = calls.start_command(total, discrete).await {
            // The run ends here, with no `endCommand` for the TUI to wait on
            calls.tell_tui(Display::CommandEnded(None)).await;
            return Err(e);
        }
        if let Some(life_cycles) = &self.config.life_cycles {
            life_cycles.start_command();
        }
        Ok(())
    }

    /// The TUI's `endCommand`, JS's, then the Rust life cycles', even if
    /// JS's throws
    pub async fn end_command(&self) -> anyhow::Result<Option<CommandEnd>> {
        let calls = self.calls();
        if calls.has_tui() {
            let summary = calls.exit_summary().await;
            calls.tell_tui(Display::CommandEnded(summary)).await;
        }
        let ended = calls.end_command(&self.take_batch_logs()).await;
        let rust = self.config.life_cycles.as_ref().map(|l| l.end_command());
        ended.map(|_| rust)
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
            self.calls().show_estimated_timings(&timings).await?;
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
        if let Some(life_cycles) = &self.config.life_cycles {
            life_cycles.start_run(&self.graph, discrete);
        }
        self.execution
            .set((Some(Instant::now()), self.execution.get().1));
        let this = Rc::clone(self);
        let coordinator = self.spawn_task(async move {
            this.execute_coordinator_loop(this.config.do_not_skip_cache, discrete)
                .await
        });
        let continuous_loops = (0..continuous).map(|_| {
            let this = Rc::clone(self);
            self.spawn_task(async move { this.execute_continuous_task_loop(continuous).await })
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
                            self.calls()
                                .set_task_status(&self.id(idx), TaskStatus::Skipped, None)
                                .await?;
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

    /// `setTaskReadiness`, for the Rust life cycles and the TUI
    pub(super) async fn set_task_readiness(
        &self,
        id: &str,
        status: TaskReadiness,
    ) -> anyhow::Result<()> {
        if let (Some(life_cycles), TaskReadiness::Ready) = (&self.config.life_cycles, status) {
            life_cycles.set_task_ready(id);
        }
        self.calls().set_task_readiness(id, status).await
    }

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
        let batch = self.shared(async move {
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
            let processed = self.shared(async move {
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

    fn detect_task_invocation_loop(&self, idx: TaskIdx) -> Option<Vec<String>> {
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
        self.calls().schedule_tasks(&self.ids(idxs)).await
    }

    // endregion

    // region discrete tasks

    fn dispatch_discrete_worker(
        self: &Rc<Self>,
        do_not_skip_cache: bool,
        task: TaskIdx,
        group_id: usize,
        may_free_early: bool,
        is_last_task: bool,
    ) {
        let worker_id = self.workers.next_id(task, group_id, may_free_early);
        let this = Rc::clone(self);
        let worker = self.shared(async move {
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
        self.calls()
            .print_task_terminal_output(&id, TaskStatus::Failure, message)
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
        self.processed(task).await?;
        let id = self.id(task);

        let wait = self.wait_for_ready_dependencies(task).await;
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
        let invocation_loop = self.detect_task_invocation_loop(task);
        let url_env = self
            .continuous
            .ready_url_env(self.config.ready_producers.get(self.graph.id(task)));
        let hash = self.hash(task);
        let start = async {
            // Here, so a stop counts it as running only once it is planned
            self.runs.start_running(task);
            self.pre_run_steps(&[task], group_id).await
        };
        let (outcome, planned) = self
            .launcher
            .run_task(
                task,
                hash.as_deref(),
                &url_env,
                is_last_task,
                invocation_loop,
                start,
            )
            .await?;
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
            planned.then_some(result.task_id.as_str()),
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
