//! The client side of one isolated plugin, with the behavior of
//! `isolation/isolated-plugin.ts`: it starts the worker, connects to its
//! socket, routes results by `tx`, and stops and restarts the worker as the
//! plugin's lifecycle allows.

use futures::FutureExt;
use interprocess::local_socket::tokio::RecvHalf;
use std::collections::HashMap;
use std::future::Future;
use std::io;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt, BufReader};
use tokio::sync::{oneshot, watch};
use tokio::task::JoinHandle;
use tokio::time::{Instant, timeout, timeout_at};
use tracing::debug;

use super::cache::{
    Answered, CallReads, EnvReads, EvaluationCache, HandOver, HookArgs, HostEnv, Recording, Slot,
};
use super::error::{Failure, IsolatedPluginClientError, WorkerExit};
use super::frames::{
    Incoming, expect_result, load_result, offered_hooks, read_incoming, require_message_pack,
};
use super::graph_calls::{
    Caching, GraphCalls, Loading, NodesCall, NodesFailure, Offered, WorkerRun, request_of,
};
use super::launcher::{
    IsolatedPluginLauncher, LaunchError, SocketPathSource, Traced, with_message_pack_env,
};
use super::lifecycle::{Lifecycle, PluginHook, PluginPhase};
use super::messages::{
    CreateNodesResults, EnvMutations, Envelope, HookFrame, HookOutcome,
    MaybeStubbedPostTasksExecutionContext, PluginWorkerLoadPayload, PluginWorkerLoadResult,
    PluginWorkerRequest, PostTasksExecutionPayload, PreTasksExecutionPayload, TracePayload,
};
use super::shutdown::ShutdownTimer;
use super::tracer::TraceLog;
use super::turns::{Turn, Turns};
use super::worker::{Answer, LiveWorker, Reply, Worker, WorkerSlot, lock};
pub use crate::native::daemon::client::LogHandler;
use crate::native::daemon::messages::EmitLogLevel;
use crate::native::daemon_environment::client_env_generation;
use crate::native::ipc::connection::{Connection, DialError};
use crate::native::ipc::framing::{FrameError, deserialize, read_frame};
use crate::native::ipc::message_pack;
use crate::native::ipc::relayed::Relayed;
use crate::native::ipc::value::DaemonValue;
use crate::native::plugins::public_api::{
    CreateDependenciesContext, CreateMetadataContext, CreateNodesContext, PreTasksExecutionContext,
    ProjectsMetadata, RawProjectGraphDependency,
};
use crate::native::project_graph::ProjectGraph;

const TIMEOUT_MINUTES: u64 = 10;
pub const MESSAGE_TIMEOUT: Duration = Duration::from_secs(60 * TIMEOUT_MINUTES);
/// Node's longest timer, which `NX_PLUGIN_NO_TIMEOUTS` uses in the TS client.
pub const NO_TIMEOUT: Duration = Duration::from_millis(2_147_483_647);
const TIMEOUT_HINT: &str =
    "As a last resort, you can set NX_PLUGIN_NO_TIMEOUTS=true to bypass this timeout.";
/// How long a failed write waits to hear that the worker exited, which says
/// more than the write's own error.
const EXIT_REPORT: Duration = Duration::from_secs(1);
const CONNECT_DELAY: Duration = Duration::from_millis(10);
const CONNECT_ATTEMPTS: u32 = 10_000;
const EARLY_START_DELAY: Duration = Duration::from_millis(5);

pub struct IsolatedPluginClientOptions {
    /// What a worker's first load asks for. Later loads use the name the
    /// first worker reported.
    pub load: PluginWorkerLoadPayload,
    /// Stamped on every message; the worker drops messages from another root.
    pub workspace_root: String,
    pub message_timeout: Duration,
    pub max_message_size: Option<u64>,
    /// How long a worker no session needs stays up, so two hook calls of one
    /// command share it.
    pub shutdown_grace: Duration,
    pub launcher: IsolatedPluginLauncher,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OutputStream {
    Stdout,
    Stderr,
}

pub type OutputHandler = Arc<dyn Fn(OutputStream, Vec<u8>) + Send + Sync>;
pub type SpawnedHandler = Arc<dyn Fn(u32) + Send + Sync>;

/// Callbacks into the embedding process.
#[derive(Default, Clone)]
pub struct IsolatedPluginClientHooks {
    pub on_log: Option<LogHandler>,
    /// The worker's stdout and stderr, and the client's own diagnostics on
    /// stderr.
    pub on_output: Option<OutputHandler>,
    pub on_spawned: Option<SpawnedHandler>,
}

struct Inner {
    options: IsolatedPluginClientOptions,
    hooks: IsolatedPluginClientHooks,
    /// The resolved name until the worker reports the plugin's own.
    name: RwLock<String>,
    worker: WorkerSlot,
    lifecycle: Mutex<Option<Lifecycle>>,
    shutdown_timer: ShutdownTimer,
    /// Requests that hold the worker up.
    pending: AtomicUsize,
    next_tx: AtomicU64,
    turns: Turns,
    released: AtomicBool,
    graph: GraphCalls,
}

/// One of the requests counted in `Inner::pending`.
struct PendingRequest<'a>(&'a AtomicUsize);

impl Drop for PendingRequest<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

#[derive(Clone)]
pub struct IsolatedPluginClient {
    inner: Arc<Inner>,
}

impl IsolatedPluginClient {
    pub fn new(options: IsolatedPluginClientOptions, hooks: IsolatedPluginClientHooks) -> Self {
        Self {
            inner: Arc::new(Inner {
                name: RwLock::new(options.load.name.clone()),
                options,
                hooks,
                worker: WorkerSlot::default(),
                lifecycle: Mutex::default(),
                shutdown_timer: ShutdownTimer::default(),
                pending: AtomicUsize::new(0),
                next_tx: AtomicU64::new(0),
                turns: Turns::default(),
                released: AtomicBool::new(false),
                graph: GraphCalls::default(),
            }),
        }
    }

    pub fn alive(&self) -> bool {
        self.inner.worker.alive()
    }

    pub fn pid(&self) -> Option<u32> {
        self.inner.worker.current().and_then(|w| w.pid)
    }

    fn name(&self) -> String {
        self.inner
            .name
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    /// Reuses results from `caching` while the environment `set_cache_env` gives says
    /// to.
    pub fn use_cache(&self, caching: Caching) {
        let _ = self.inner.graph.caching.set(caching);
    }

    pub fn set_cache_env(&self, env: HostEnv) {
        self.inner.graph.set_env(env);
    }

    /// Resolves once no recording needs the embedding process.
    pub fn recordings_handed_over(&self) -> impl Future<Output = ()> + Send + use<> {
        self.inner.graph.handed_over()
    }

    /// Reads what the plugin offers: from `declared`, its manifest, or from an earlier
    /// load that still holds, or else from the first worker, which it starts. A
    /// failure shuts the worker down: a timed-out one is still running.
    pub async fn load(
        &self,
        declared: Option<PluginWorkerLoadResult>,
    ) -> Result<PluginWorkerLoadResult, Failure> {
        let _loading = Loading::start();
        let runtime = tokio::runtime::Handle::current();
        self.inner.graph.bind(runtime.clone());
        self.inner.shutdown_timer.bind(runtime);
        let env = self.inner.graph.env();
        if let Some(caching) = self.inner.graph.caching(&env) {
            let is_declared = declared.is_some();
            let known = match declared {
                Some(declared) => Some(declared),
                None => {
                    let cache = caching.cache.clone();
                    let env = env.clone();
                    blocking(move || cache.lookup_load(&env)).await.flatten()
                }
            };
            if let Some(known) = known {
                *lock(&self.inner.graph.expected) = Some((known.clone(), is_declared));
                self.set_up(&known);
                self.start_early(&known, caching.cache.clone());
                return Ok(known);
            }
        }
        let result = match self.spawn_and_connect().await {
            Ok((_, result)) => result,
            Err(failure) => {
                self.shutdown();
                return Err(failure);
            }
        };
        self.set_up(&result);
        Ok(result)
    }

    fn set_up(&self, result: &PluginWorkerLoadResult) {
        let lifecycle = Lifecycle::new(&offered_hooks(result));
        let shutdown_now = lifecycle.should_shutdown_immediately();
        if let Some(name) = result.name.raw().as_str() {
            *self.inner.name.write().unwrap_or_else(|e| e.into_inner()) = name.into();
        }
        *lock(&self.inner.graph.offered) = Offered::of(result);
        *lock(&self.inner.lifecycle) = Some(lifecycle);
        if shutdown_now {
            self.shutdown();
        }
    }

    /// Starts the worker of a plugin with nothing cached to answer a graph hook from,
    /// so plugins load together instead of each when it is first called.
    fn start_early(&self, known: &PluginWorkerLoadResult, cache: Arc<EvaluationCache>) {
        let client = self.clone();
        let offered = Offered::of(known);
        tokio::spawn(async move {
            let misses = move || {
                (offered.nodes && !cache.has_entry(Slot::CreateNodes))
                    || (offered.dependencies
                        && !(offered.caches_dependencies()
                            && cache.has_entry(Slot::CreateDependencies)))
            };
            if !blocking(misses).await.unwrap_or(false) {
                return;
            }
            // By then the loads that need no worker are done.
            tokio::time::sleep(EARLY_START_DELAY).await;
            Loading::done().await;
            // A hook call that got here first started the worker, and may have stopped it.
            if client.inner.released.load(Ordering::SeqCst)
                || client.inner.graph.started_calls() > 0
            {
                return;
            }
            if let Err(failure) = client.ensure_alive().await {
                debug!(
                    "[isolated-plugin] could not start \"{}\" early: {failure:?}",
                    client.name()
                );
            }
        });
    }

    /// Hooks reach the worker in the order these methods are called, whenever
    /// their futures are polled.
    ///
    /// `None` from a hook means the worker no longer offers it, as a respawn
    /// under a changed env can do. A `standalone` call opens and closes a
    /// graph session of its own, for when no `createDependencies` follows.
    pub fn create_nodes(
        &self,
        config_files: Vec<String>,
        context: CreateNodesContext,
        standalone: bool,
    ) -> impl Future<Output = Result<Option<CreateNodesResults>, Failure>> + Send + use<> {
        let (config_files, context) = (Arc::new(config_files), Arc::new(context));
        let nodes = self
            .inner
            .graph
            .start_nodes(config_files.clone(), context.clone());
        let args = HookArgs::CreateNodes {
            config_files,
            context,
        };
        let outcome = self.call_graph_hook(args, standalone, Some(nodes));
        async move { Ok(outcome.await?.map(|o| o.result.unwrap_or_default())) }
    }

    pub fn create_dependencies(
        &self,
        context: Arc<CreateDependenciesContext>,
    ) -> impl Future<Output = Result<Option<Relayed<Vec<RawProjectGraphDependency>>>, Failure>>
    + Send
    + use<> {
        let args = HookArgs::CreateDependencies {
            context,
            nodes_stamp: None,
        };
        let outcome = self.call_graph_hook(args, false, self.inner.graph.latest_nodes());
        async move {
            Ok(outcome.await?.map(|o| {
                o.dependencies
                    .unwrap_or_else(|| DaemonValue::Array(vec![]).into())
            }))
        }
    }

    pub fn create_metadata(
        &self,
        graph: Arc<Relayed<ProjectGraph>>,
        context: CreateMetadataContext,
    ) -> impl Future<Output = Result<Option<Relayed<ProjectsMetadata>>, Failure>> + Send + use<>
    {
        let args = HookArgs::CreateMetadata {
            graph,
            context: Arc::new(context),
        };
        let outcome = self.call_graph_hook(args, false, self.inner.graph.latest_nodes());
        async move { Ok(outcome.await?.map(|o| o.metadata.unwrap_or_default())) }
    }

    pub fn pre_tasks_execution(
        &self,
        context: PreTasksExecutionContext,
    ) -> impl Future<Output = Result<Option<EnvMutations>, Failure>> + Send + use<> {
        let request = PluginWorkerRequest::PreTasksExecution {
            payload: PreTasksExecutionPayload { context },
        };
        let outcome = self.call_hook(PluginHook::PreTasksExecution, false, request);
        async move { Ok(outcome.await?.map(|o| o.mutations.unwrap_or_default())) }
    }

    pub fn post_tasks_execution(
        &self,
        context: MaybeStubbedPostTasksExecutionContext,
    ) -> impl Future<Output = Result<(), Failure>> + Send + use<> {
        let request = PluginWorkerRequest::PostTasksExecution {
            payload: PostTasksExecutionPayload { context },
        };
        let outcome = self.call_hook(PluginHook::PostTasksExecution, false, request);
        async move { outcome.await.map(drop) }
    }

    /// Runs a task hook inside its lifecycle session. Its turn is taken before the
    /// future is first polled.
    fn call_hook(
        &self,
        hook: PluginHook,
        standalone: bool,
        request: PluginWorkerRequest,
    ) -> impl Future<Output = Result<Option<HookOutcome>, Failure>> + Send + use<> {
        let client = self.clone();
        let turn = self.inner.turns.take();
        async move {
            let call = async {
                client.inner.graph.recorded().await;
                client.inner.shutdown_timer.cancel();
                client
                    .hold_during(hook, client.answer_hook(hook, request, turn))
                    .await
            };
            client.in_session(hook, standalone, call).await
        }
    }

    /// Runs a graph hook inside its lifecycle session, or answers it from the cache.
    /// `nodes` is the createNodes call made last, which for createNodes is this one.
    fn call_graph_hook(
        &self,
        args: HookArgs,
        standalone: bool,
        nodes: Option<Arc<NodesCall>>,
    ) -> impl Future<Output = Result<Option<HookOutcome>, Failure>> + Send + use<> {
        let client = self.clone();
        let turn = self.inner.turns.take();
        let env = self.inner.graph.env();
        async move {
            let hook = hook_of(&args);
            let call = async {
                let result = client
                    .answer_graph_hook(&args, &env, nodes.as_ref(), turn)
                    .await;
                if let (HookArgs::CreateNodes { .. }, Some(nodes), Err(_)) =
                    (&args, &nodes, &result)
                {
                    *lock(&nodes.failure) = Some(client.nodes_failure());
                }
                result
            };
            client.in_session(hook, standalone, call).await
        }
    }

    async fn in_session<T>(
        &self,
        hook: PluginHook,
        standalone: bool,
        call: impl Future<Output = Result<T, Failure>>,
    ) -> Result<T, Failure> {
        self.with_lifecycle(|lifecycle| lifecycle.enter(hook, standalone))?;
        let result = call.await;
        if self.with_lifecycle(|lifecycle| lifecycle.exit(hook, standalone))? {
            self.schedule_shutdown(hook);
        }
        result
    }

    fn with_lifecycle<T>(
        &self,
        f: impl FnOnce(&mut Lifecycle) -> Result<T, String>,
    ) -> Result<T, Failure> {
        let mut lifecycle = lock(&self.inner.lifecycle);
        let lifecycle = lifecycle
            .as_mut()
            .ok_or(IsolatedPluginClientError::NotConnected)?;
        f(lifecycle).map_err(|e| IsolatedPluginClientError::Lifecycle(e).into())
    }

    async fn hold_during<T>(
        &self,
        hook: PluginHook,
        call: impl Future<Output = Result<T, Failure>>,
    ) -> Result<T, Failure> {
        let pending = self.hold_worker();
        let result = call.await;
        drop(pending);
        // A released plugin still answers, then shuts its worker straight
        // back down.
        if self.inner.released.load(Ordering::SeqCst) {
            self.shutdown_if_inactive(hook);
        }
        result
    }

    async fn answer_hook(
        &self,
        hook: PluginHook,
        request: PluginWorkerRequest,
        mut turn: Turn,
    ) -> Result<Option<HookOutcome>, Failure> {
        let worker = self.ensure_alive().await?;
        let _call = self.inner.graph.begin_call();
        if !worker.offers(hook) {
            turn.wait().await;
            return Ok(None);
        }
        worker.run.answered(false);
        self.ask(&worker, request, Some(turn), None).await.map(Some)
    }

    /// `ran` is the createNodes call the request runs.
    async fn ask(
        &self,
        worker: &Arc<Worker>,
        request: PluginWorkerRequest,
        turn: Option<Turn>,
        ran: Option<u64>,
    ) -> Result<HookOutcome, Failure> {
        let sent = request.kind();
        let (kind, answer) = self.send_request(worker, request, turn, ran).await?;
        expect_result(sent, &kind)?;
        self.hook_outcome(sent, answer)
    }

    async fn answer_graph_hook(
        &self,
        args: &HookArgs,
        env: &Arc<HostEnv>,
        nodes: Option<&Arc<NodesCall>>,
        turn: Turn,
    ) -> Result<Option<HookOutcome>, Failure> {
        let graph = &self.inner.graph;
        graph.recorded().await;
        if let Some(Caching { cache, .. }) = graph.caching(env) {
            let (cache, env) = (cache.clone(), env.clone());
            if let (HookArgs::CreateNodes { config_files, .. }, Some(nodes)) = (args, nodes)
                && config_files.is_empty()
            {
                // Nothing matched, so there is nothing to start a worker for.
                *lock(&nodes.stamp) = Some("no-config-files".to_string());
                graph.in_background(|handed_over| {
                    blocking(move || cache.store_unmatched(&env, handed_over))
                        .map(drop)
                        .boxed()
                });
                // A short command can end before the worker's shutdown stores the load.
                graph.flush_load_store();
                turn.pass();
                return Ok(Some(HookOutcome {
                    result: Some(vec![]),
                    ..Default::default()
                }));
            }
            let offered = *lock(&graph.offered);
            if let Some(cached) = offered.cached(args, nodes.map(|nodes| &**nodes))
                && let Some((outcome, stamp)) = blocking(move || cache.lookup(&cached, &env))
                    .await
                    .flatten()
            {
                if let (HookArgs::CreateNodes { .. }, Some(nodes)) = (args, nodes) {
                    *lock(&nodes.stamp) = Some(stamp);
                }
                turn.pass();
                return Ok(Some(outcome));
            }
        }
        self.inner.shutdown_timer.cancel();
        self.hold_during(hook_of(args), self.run_graph_hook(args, env, nodes, turn))
            .await
    }

    /// Runs a graph hook in the worker, traced when its result can be stored, and
    /// stores the result with what the call read. The first entry has no paths to
    /// carry forward, so it comes from a call made with plugin caches off.
    async fn run_graph_hook(
        &self,
        args: &HookArgs,
        env: &Arc<HostEnv>,
        nodes: Option<&Arc<NodesCall>>,
        mut turn: Turn,
    ) -> Result<Option<HookOutcome>, Failure> {
        let graph = &self.inner.graph;
        let (hook, slot) = (hook_of(args), args.slot());
        let mut worker = self.ensure_alive().await?;
        let _call = graph.begin_call();
        if !worker.offers(hook) {
            turn.wait().await;
            return Ok(None);
        }
        let offered = *lock(&graph.offered);
        let cache = graph.caching(env).map(|caching| caching.cache.clone());
        let cached = cache
            .clone()
            .zip(offered.cached(args, nodes.map(|nodes| &**nodes)));
        // A call that ran as the worker started may be recording.
        graph.recorded().await;
        worker.run.load_checked().await;

        // With no paths to carry forward, the call's reads must be complete. They are
        // when the worker has answered no other call, or when what it read for the
        // others is counted too. Any call must run alone, or it could use what
        // another one loaded and not read it.
        let mut traceable = false;
        let mut first_entry = false;
        if let Some((cache, _)) = &cached
            && worker.run.trace().is_some()
        {
            let (cache, untraced) = (cache.clone(), worker.run.ran_untraced());
            let checks = move || {
                let traceable = !cache.is_unstorable(slot);
                (
                    traceable,
                    traceable && (untraced || !cache.can_carry_forward(slot)),
                )
            };
            (traceable, first_entry) = blocking(checks).await.unwrap_or_default();
        }
        let mut alone = graph.is_only_call();
        let needs_new_worker = worker.run.env_generation != client_env_generation()
            || (first_entry && worker.run.needs_replacing());
        if alone && traceable && needs_new_worker {
            // A restart would fail a pending `set_worker_env`.
            alone = self.inner.pending.load(Ordering::SeqCst) == 1;
            if alone {
                debug!(
                    "[isolated-plugin] restarting the worker for \"{}\" to record what it reads",
                    self.name()
                );
                self.shutdown();
                worker = self.ensure_alive().await?;
                if !worker.offers(hook) {
                    turn.wait().await;
                    return Ok(None);
                }
                worker.run.load_checked().await;
                // Another call can reach the new worker while it starts.
                alone = graph.is_only_call();
            }
        }

        let log = (traceable && alone).then(|| worker.run.trace()).flatten();
        let started = match (&log, cached.clone()) {
            (Some(_), Some((cache, _))) => blocking(move || cache.start_stamp()).await.flatten(),
            _ => None,
        };
        let tracing = log.zip(started).zip(cached);
        let trace = TracePayload {
            trace_id: tracing
                .is_some()
                .then(|| self.next_tx(&worker, &format!("{}Trace", hook.name()))),
            bypass_plugin_caches: tracing.is_some() && first_entry,
        };
        let earlier = if first_entry {
            worker.run.earlier_calls()
        } else {
            vec![]
        };
        let started_calls = graph.started_calls();
        let generation = client_env_generation();
        // The host is idle while the workers answer.
        graph.flush_load_store();

        let traced_worker = worker.clone();
        let result = async {
            if let Some(nodes) = nodes
                && offered.reads_nodes_state(args)
                && worker.offers(PluginHook::CreateNodes)
            {
                // Holding the turn keeps any other call from running in between.
                turn.wait().await;
                self.restore_nodes_state(&mut worker, nodes, &trace).await?;
            }
            let ran = match args {
                HookArgs::CreateNodes { .. } => nodes.map(|nodes| nodes.id),
                _ => None,
            };
            let request = request_of(args, trace.clone());
            self.ask(&worker, request, Some(turn), ran).await
        }
        .await;

        let same_worker = Arc::ptr_eq(&worker, &traced_worker);
        worker.run.answered(tracing.is_some() && same_worker);
        if let (Ok(outcome), Some(((log, started), (cache, args)))) = (&result, tracing)
            && let Some(env_reads) = outcome.env_reads.clone()
        {
            // A call that started meanwhile can have replaced state this one used. A
            // createNodes answered from cache does so when a later hook replays it.
            let newer_nodes = match (graph.latest_nodes(), nodes) {
                (Some(latest), Some(nodes)) => latest.id != nodes.id,
                (latest, _) => latest.is_some(),
            };
            let overlapped = graph.started_calls() != started_calls
                || (hook != PluginHook::CreateNodes && newer_nodes);
            if overlapped {
                cache.log(slot, "not caching: another hook call started while it ran");
            } else if same_worker && let Some(answered) = Answered::of(&args, outcome) {
                let recording = GraphRecording {
                    cache,
                    args,
                    answered,
                    env: env.clone(),
                    env_reads,
                    log,
                    trace_id: trace.trace_id.unwrap_or_default(),
                    started,
                    bypassed: first_entry,
                    earlier,
                    worker,
                    generation,
                    nodes: nodes.filter(|_| hook == PluginHook::CreateNodes).cloned(),
                };
                graph.record(|handed_over| recording.store(handed_over).boxed());
                return result.map(Some);
            }
        }
        worker.run.record(None);
        if let Some(cache) = cache {
            // The call may have filled the plugin's caches with results whose reads no
            // entry holds.
            blocking(move || cache.forget(slot)).await;
        }
        result.map(Some)
    }

    /// Runs `nodes` again unless it is the last one the worker ran. A call that may
    /// have stopped its worker runs again only to replace an older call's state.
    async fn restore_nodes_state(
        &self,
        worker: &mut Arc<Worker>,
        nodes: &Arc<NodesCall>,
        trace: &TracePayload,
    ) -> Result<(), Failure> {
        let ran = worker.run.nodes_ran();
        let failure = *lock(&nodes.failure);
        if ran == Some(nodes.id) || (failure == Some(NodesFailure::WorkerStopped) && ran.is_none())
        {
            return Ok(());
        }
        let args = HookArgs::CreateNodes {
            config_files: nodes.config_files.clone(),
            context: nodes.context.clone(),
        };
        let request = request_of(&args, trace.clone());
        if let Err(error) = self.ask(worker, request, None, Some(nodes.id)).await {
            // A call that failed already reported it, and later hooks still run.
            if failure.is_none() {
                return Err(error);
            }
            *lock(&nodes.failure) = Some(self.nodes_failure());
            *worker = self.ensure_alive().await?;
        }
        Ok(())
    }

    fn nodes_failure(&self) -> NodesFailure {
        if self.alive() {
            NodesFailure::Error
        } else {
            NodesFailure::WorkerStopped
        }
    }

    /// Keeps the worker from being shut down as inactive until dropped. Taken
    /// before looking at whether the worker is alive, so it cannot stop in
    /// between.
    fn hold_worker(&self) -> PendingRequest<'_> {
        self.inner.pending.fetch_add(1, Ordering::SeqCst);
        PendingRequest(&self.inner.pending)
    }

    /// Restarts a stopped worker. Concurrent callers share one restart, and a
    /// failed one is retried by the next caller.
    async fn ensure_alive(&self) -> Result<Arc<Worker>, Failure> {
        let live = self.inner.worker.live_or_start(|generation| {
            debug!("[plugin-client] restarting worker for \"{}\"", self.name());
            let client = self.clone();
            async move {
                let result = client.spawn_and_connect().await;
                if result.is_err() {
                    client.inner.worker.start_failed(generation);
                }
                result.map(|(worker, _)| worker)
            }
            .boxed()
            .shared()
        });
        match live {
            LiveWorker::Running(worker) => Ok(worker),
            LiveWorker::Starting(connecting) => connecting.await,
        }
    }

    /// The environment the next worker starts with.
    pub fn set_spawn_env(&self, env: HashMap<String, String>) {
        self.inner.options.launcher.set_env(env);
    }

    /// Where the next workers listen.
    pub fn set_socket_path(&self, socket_path: SocketPathSource) {
        self.inner.options.launcher.set_socket_path(socket_path);
    }

    /// Forwards `env` to a running worker. A worker still starting gets it
    /// once it loads. Hooks called later reach the worker after it.
    pub fn set_worker_env(
        &self,
        env: HashMap<String, String>,
    ) -> impl Future<Output = Result<(), Failure>> + Send + use<> {
        let client = self.clone();
        let mut turn = self.inner.turns.take();
        async move {
            if let Some(connecting) = client.inner.worker.starting() {
                connecting.await?;
            }
            let pending = client.hold_worker();
            let Some(worker) = client.inner.worker.live() else {
                drop(pending);
                turn.wait().await;
                return Ok(());
            };
            let request = PluginWorkerRequest::SetWorkerEnv {
                payload: with_message_pack_env(env),
            };
            let (kind, answer) = client
                .send_request(&worker, request, Some(turn), None)
                .await?;
            expect_result("setWorkerEnv", &kind)?;
            client.hook_outcome("setWorkerEnv", answer).map(drop)
        }
    }

    /// A hook's typed result. The error a plugin threw comes back as the
    /// value the worker sent. A result without its hook's shape is refused
    /// whole; what the plugin returned is passed on unread.
    fn hook_outcome(&self, sent: &str, answer: Answer) -> Result<HookOutcome, Failure> {
        let payload = match answer {
            Answer::Hook(outcome) => *outcome,
            Answer::Frame(frame) => {
                deserialize::<HookFrame>(&frame, self.inner.options.max_message_size)
                    .map_err(|e| {
                        IsolatedPluginClientError::UnexpectedResult(format!(
                            "Plugin worker \"{}\" sent a {sent} result Nx could not read: {e}",
                            self.name(),
                        ))
                    })?
                    .payload
            }
        };
        if payload.success == Some(false) {
            return Err(Failure::Worker(payload.error.unwrap_or_default()));
        }
        Ok(payload)
    }

    pub fn notify_phase_aborted(&self, phase: PluginPhase, last_completed: PluginHook) {
        let shut_down = lock(&self.inner.lifecycle)
            .as_mut()
            .is_some_and(|lifecycle| lifecycle.notify_phase_aborted(phase, last_completed));
        if shut_down {
            self.schedule_shutdown(last_completed);
        }
    }

    /// Shuts down for good: a later hook still answers, then stops the
    /// worker again.
    pub fn dispose(&self) {
        self.inner.released.store(true, Ordering::SeqCst);
        self.shutdown();
    }

    /// Ends the connection, which the worker exits on, and stops forwarding
    /// its output. A worker still starting is left to the hook call waiting for
    /// it.
    pub fn shutdown(&self) {
        self.inner.graph.flush_load_store();
        self.inner.shutdown_timer.cancel();
        if let Some(worker) = self.inner.worker.take_if(|| true) {
            worker.close();
        }
    }

    /// Shuts the worker down after the grace period, unless a hook call comes
    /// first.
    fn schedule_shutdown(&self, hook: PluginHook) {
        let client = self.clone();
        let grace = self.inner.options.shutdown_grace;
        let scheduled = self
            .inner
            .shutdown_timer
            .schedule(grace, move |id| async move {
                if client.inner.shutdown_timer.is_due(id) {
                    client.shutdown_if_inactive(hook);
                }
            });
        if !scheduled {
            self.shutdown_if_inactive(hook);
        }
    }

    fn shutdown_if_inactive(&self, hook: PluginHook) {
        let name = self.name();
        let pending = || self.inner.pending.load(Ordering::SeqCst);
        if let Some(worker) = self.inner.worker.take_if(|| pending() == 0) {
            debug!(
                "[isolated-plugin] shutting down worker for \"{name}\" after {}",
                hook.name()
            );
            self.inner.graph.flush_load_store();
            self.inner.shutdown_timer.cancel();
            worker.close();
        } else if pending() > 0 {
            debug!(
                "[isolated-plugin] worker for \"{name}\" has {} pending request(s), not shutting down yet",
                pending()
            );
        }
    }

    async fn spawn_and_connect(&self) -> Result<(Arc<Worker>, PluginWorkerLoadResult), Failure> {
        let name = self.name();
        let env = self.inner.graph.env();
        let generation = client_env_generation();
        let mut traced = None;
        if let Some(caching) = self.inner.graph.caching(&env) {
            let values = caching.cache.worker_env().await;
            let Caching { cache, tracer } = caching.clone();
            let opened = blocking(move || {
                let started = cache.start_stamp()?;
                tracer
                    .open()
                    .inspect_err(|e| debug!("[read-tracing] not tracing the plugin worker: {e:#}"))
                    .ok()
                    .map(|log| (log, started))
            });
            traced = opened.await.flatten().map(|opened| (opened, values));
        }
        let traced_spawn = traced.as_ref().zip(self.inner.graph.caching.get()).map(
            |(((log, _), values), caching)| Traced {
                tracer: &caching.tracer,
                log,
                values: values.clone(),
            },
        );
        let process = self
            .inner
            .options
            .launcher
            .spawn(traced_spawn)
            .map_err(|e| match e {
                LaunchError::SocketPath(detail) => IsolatedPluginClientError::SocketPath {
                    name: name.clone(),
                    detail,
                },
                LaunchError::Spawn(e) => {
                    debug!("[isolated-plugin] could not spawn worker for \"{name}\": {e}");
                    IsolatedPluginClientError::StartFailed { name: name.clone() }
                }
            })?;
        let pid = process.pid;
        debug!(
            "[isolated-plugin] spawned worker for \"{name}\" (pid: {pid:?}, socket: {})",
            process.socket_path.display()
        );
        if let (Some(pid), Some(on_spawned)) = (pid, &self.inner.hooks.on_spawned) {
            on_spawned(pid);
        }

        let (log, started) = traced.map(|(opened, _)| opened).unzip();
        let worker = Arc::new(Worker::new(pid, WorkerRun::new(generation, started, log)));
        if let Some(stdout) = process.stdout {
            self.forward(stdout, OutputStream::Stdout, &worker);
        }
        if let Some(stderr) = process.stderr {
            self.forward(stderr, OutputStream::Stderr, &worker);
        }
        let exited = process.exited;

        let connection = self
            .connect(&process.socket_path, &name, exited.clone(), process.kill)
            .await?;
        debug!("[isolated-plugin] connected to worker for \"{name}\" (pid: {pid:?})");
        let (reader, writer) = connection.into_halves();
        worker.attach(writer);
        self.inner.worker.install(worker.clone());
        let reading = self.read_frames(reader, &worker);
        self.on_exit(exited, reading, &worker);

        let mut loaded = self.load_plugin(&worker, name).await;
        if let Ok(result) = &mut loaded {
            self.check_expected_hooks(result);
            self.keep_load(&worker, result, env);
            self.inner
                .worker
                .mark_loaded(&worker, offered_hooks(result));
        } else {
            // A worker that failed to load may still be running.
            self.inner.worker.mark_unusable(&worker);
            worker.close();
        }
        loaded.map(|result| (worker, result))
    }

    /// Reads what a traced worker touched as it loaded, and has that stored with
    /// `loaded` once it delays no call.
    fn keep_load(
        &self,
        worker: &Arc<Worker>,
        loaded: &mut PluginWorkerLoadResult,
        env: Arc<HostEnv>,
    ) {
        let env_reads = loaded.env_reads.take();
        let Some(caching) = self.inner.graph.caching(&env) else {
            return;
        };
        let (Some(log), Some(started)) = (worker.run.trace(), worker.run.load_started) else {
            return;
        };
        let read = tokio::spawn(async move { log.log.load().await });
        let trace = async move { read.await.ok()?.ok()?.trace }.boxed().shared();
        let (checked, name) = (trace.clone(), self.name());
        let checked_worker = Arc::downgrade(worker);
        worker.run.check_load(
            async move {
                if checked.await.is_none()
                    && let Some(worker) = checked_worker.upgrade()
                {
                    debug!(
                        "[isolated-plugin] \"{name}\" loaded untraced, so its hook results are not cached"
                    );
                    worker.run.drop_trace();
                }
            }
            .boxed(),
        );
        let Some(env_reads) = env_reads else {
            return;
        };
        let (cache, loaded, worker) = (caching.cache.clone(), loaded.clone(), worker.clone());
        *lock(&self.inner.graph.store_load) = Some(Box::new(move |handed_over| {
            async move {
                let Some(trace) = trace.await else {
                    return;
                };
                if !env_held(&worker, worker.run.env_generation) {
                    return;
                }
                let recording = Recording {
                    reads: CallReads {
                        trace,
                        env: env_reads,
                        load_started: Some(started),
                    },
                    started,
                    bypassed_plugin_caches: false,
                    handed_over,
                };
                blocking(move || cache.store_load(&loaded, &env, recording)).await;
            }
            .boxed()
        }));
    }

    /// Reports a plugin whose worker registers other hooks than it was set up with.
    fn check_expected_hooks(&self, loaded: &PluginWorkerLoadResult) {
        let Some((expected, declared)) = lock(&self.inner.graph.expected).take() else {
            return;
        };
        let same = expected.name == loaded.name
            && expected.create_nodes_pattern == loaded.create_nodes_pattern
            && offered_hooks(&expected) == offered_hooks(loaded);
        if same {
            return;
        }
        let name = self.name();
        if !declared {
            debug!(
                "[isolated-plugin] \"{name}\" registers different hooks than its cached load result; the next load uses the new one"
            );
        } else if let Some(on_log) = &self.inner.hooks.on_log {
            on_log(
                EmitLogLevel::Warn,
                format!(
                    "The Nx plugin \"{name}\" registers different hooks than its plugin manifest (\"nx-plugins\" in package.json) declares. Nx calls only the declared hooks."
                ),
            );
        }
    }

    async fn load_plugin(
        &self,
        worker: &Arc<Worker>,
        name: String,
    ) -> Result<PluginWorkerLoadResult, Failure> {
        let request = PluginWorkerRequest::Load {
            payload: PluginWorkerLoadPayload {
                name,
                ..self.inner.options.load.clone()
            },
        };
        let (kind, answer) = self.send_request(worker, request, None, None).await?;
        expect_result("load", &kind)?;
        let Answer::Frame(frame) = answer else {
            return Err(
                IsolatedPluginClientError::UnexpectedResult("Expected loadResult".into()).into(),
            );
        };
        load_result(&frame, self.inner.options.max_message_size)
    }

    async fn connect(
        &self,
        socket_path: &Path,
        name: &str,
        mut exited: watch::Receiver<Option<WorkerExit>>,
        kill: oneshot::Sender<()>,
    ) -> Result<Connection, Failure> {
        let exit = async {
            let exit = exited.wait_for(Option::is_some).await;
            let exit = exit.ok().and_then(|exit| exit.clone());
            match exit {
                Some(exit) => exit,
                None => std::future::pending().await,
            }
        };
        let name = name.to_string();
        Connection::dial_until(socket_path, CONNECT_DELAY, CONNECT_ATTEMPTS, exit)
            .await
            .map_err(|error| {
                match error {
                    DialError::Stopped(exit) => {
                        IsolatedPluginClientError::ExitedBeforeConnect { name, exit }
                    }
                    DialError::Refused(e) => {
                        // Left running, it would report its own connect timeout
                        // into whatever this process prints by then.
                        let _ = kill.send(());
                        IsolatedPluginClientError::ConnectRefused {
                            name,
                            detail: describe_connect_error(&e, socket_path),
                        }
                    }
                    DialError::OutOfAttempts => IsolatedPluginClientError::StartFailed { name },
                }
                .into()
            })
    }

    fn forward(
        &self,
        mut source: impl AsyncRead + Unpin + Send + 'static,
        stream: OutputStream,
        worker: &Arc<Worker>,
    ) {
        let on_output = self.inner.hooks.on_output.clone();
        let worker = Arc::downgrade(worker);
        tokio::spawn(async move {
            let mut buffer = vec![0u8; 64 * 1024];
            loop {
                let read = match source.read(&mut buffer).await {
                    Ok(0) | Err(_) => return,
                    Ok(read) => read,
                };
                let forwarding = worker.upgrade().is_some_and(|w| w.is_forwarding());
                if let (true, Some(on_output)) = (forwarding, &on_output) {
                    on_output(stream, buffer[..read].to_vec());
                }
            }
        });
    }

    fn read_frames(&self, mut reader: BufReader<RecvHalf>, worker: &Arc<Worker>) -> JoinHandle<()> {
        let client = self.clone();
        let worker_ref = Arc::downgrade(worker);
        let max = self.inner.options.max_message_size;
        let task = tokio::spawn(async move {
            loop {
                let frame = read_frame(&mut reader, max).await;
                let Some(worker) = worker_ref.upgrade() else {
                    return;
                };
                match frame {
                    Ok(Some(frame)) => {
                        if let Err(error) = require_message_pack(&frame) {
                            client.on_framing_failure(&worker, error);
                            return;
                        }
                        client.on_frame(&worker, frame)
                    }
                    Ok(None) | Err(FrameError::Io(_)) => return,
                    Err(error) => {
                        client.on_framing_failure(&worker, error);
                        return;
                    }
                }
            }
        });
        worker.set_reader(task.abort_handle());
        task
    }

    fn on_frame(&self, worker: &Worker, frame: Vec<u8>) {
        match read_incoming(frame, self.inner.options.max_message_size) {
            Incoming::Result { tx, kind, answer } => worker.answer(&tx, Ok((kind, answer))),
            Incoming::Log(log) => {
                if let Some(on_log) = &self.inner.hooks.on_log {
                    on_log(log.level, log.message);
                }
            }
            Incoming::Unreadable(error) => self.print_error(format!(
                "[plugin-client] \"{}\" sent a message that could not be parsed: {error}",
                self.name()
            )),
            Incoming::Ignored => {}
        }
    }

    /// The worker may still be running: it is the stream that failed.
    fn on_framing_failure(&self, worker: &Arc<Worker>, error: FrameError) {
        let message = format!(
            "Plugin worker \"{}\" sent a message the host could not read, so its connection was dropped. {error}",
            self.name()
        );
        self.inner.worker.mark_unusable(worker);
        worker.disconnect();
        if worker.fail(IsolatedPluginClientError::Framing(message.clone()).into()) == 0 {
            self.print_error(message);
        }
    }

    fn on_exit(
        &self,
        mut exited: watch::Receiver<Option<WorkerExit>>,
        reading: JoinHandle<()>,
        worker: &Arc<Worker>,
    ) {
        let client = self.clone();
        let worker = worker.clone();
        tokio::spawn(async move {
            let Ok(exit) = exited.wait_for(Option::is_some).await.map(|e| e.clone()) else {
                return;
            };
            if worker.is_closed() {
                // It may have answered before it exited.
                let _ = reading.await;
                worker.fail(IsolatedPluginClientError::NotConnected.into());
                return;
            }
            client.inner.worker.mark_unusable(&worker);
            worker.fail(
                IsolatedPluginClientError::Exited {
                    name: client.name(),
                    exit: exit.expect("waited for an exit"),
                }
                .into(),
            );
        });
    }

    fn print_error(&self, message: String) {
        if let Some(on_output) = &self.inner.hooks.on_output {
            on_output(OutputStream::Stderr, format!("{message}\n").into_bytes());
        }
    }

    /// Sends `request` to `worker` once `turn` comes and waits for its result,
    /// all within one timeout. A worker that exits fails the request wherever
    /// it is.
    /// `turn` is freed once the request is written. `ran` is the createNodes call the
    /// request runs.
    async fn send_request(
        &self,
        worker: &Arc<Worker>,
        request: PluginWorkerRequest,
        mut turn: Option<Turn>,
        ran: Option<u64>,
    ) -> Result<(String, Answer), Failure> {
        let kind = request.kind();
        let name = self.name();
        let tx = self.next_tx(worker, kind);
        let frame = self.encode(&request, &tx)?;
        drop(request);
        let mut receiver = worker.expect(tx.clone());
        let deadline = Instant::now() + self.inner.options.message_timeout;
        let timed_out = || IsolatedPluginClientError::Timeout(self.timeout_message(kind, &name));

        let send = async {
            if let Some(turn) = &mut turn {
                turn.wait().await;
            }
            if let Some(ran) = ran {
                worker.run.run_nodes(ran);
            }
            worker.write(&frame).await
        };
        let result = tokio::select! {
            biased;
            reply = &mut receiver => settle(reply),
            sent = timeout_at(deadline, send) => match sent {
                Ok(Ok(())) => {
                    drop(turn);
                    drop(frame);
                    match timeout_at(deadline, receiver).await {
                        Ok(reply) => settle(reply),
                        Err(_) => Err(timed_out().into()),
                    }
                }
                // Shut down on purpose: on Unix, requests already sent may still answer.
                Ok(Err(error)) if worker.is_closed() => Err(error),
                Ok(Err(error)) => match timeout(EXIT_REPORT, receiver).await {
                    Ok(reply) => settle(reply),
                    Err(_) => Err(self.abandon(worker, error)),
                },
                Err(_) => Err(self.abandon(worker, timed_out().into())),
            },
        };

        worker.forget(&tx);
        result
    }

    fn next_tx(&self, worker: &Worker, kind: &str) -> String {
        let pid = worker.pid.map(|p| p.to_string()).unwrap_or_default();
        let n = self.inner.next_tx.fetch_add(1, Ordering::Relaxed);
        format!("{}:{pid}:{kind}:{n}", self.name())
    }

    /// Gives up on a worker whose stream may end in part of a frame, and with
    /// it on the requests queued behind that frame.
    fn abandon(&self, worker: &Arc<Worker>, cause: Failure) -> Failure {
        self.inner.worker.mark_unusable(worker);
        worker.close();
        worker.fail(cause.clone());
        cause
    }

    fn encode(&self, request: &PluginWorkerRequest, tx: &str) -> Result<Vec<u8>, Failure> {
        let envelope = Envelope {
            request,
            tx,
            workspace_root: &self.inner.options.workspace_root,
        };
        let mut bytes = vec![message_pack::MESSAGE_PACK_MARKER];
        message_pack::write_message(&mut bytes, &envelope)
            .map_err(|e| IsolatedPluginClientError::Io(e.to_string()))?;
        Ok(bytes)
    }

    fn timeout_message(&self, kind: &str, name: &str) -> String {
        match kind {
            "load" => {
                let load = &self.inner.options.load;
                let plugin = load.plugin.raw();
                let module = plugin.get("plugin").unwrap_or(plugin);
                let module = module.as_str().unwrap_or(&load.name);
                format!(
                    "Loading \"{module}\" timed out after {TIMEOUT_MINUTES} minutes. {TIMEOUT_HINT}"
                )
            }
            _ => format!(
                "{name} timed out after {TIMEOUT_MINUTES} minutes during {kind}. {TIMEOUT_HINT}"
            ),
        }
    }
}

/// A traced call whose result is being stored.
struct GraphRecording {
    cache: Arc<EvaluationCache>,
    args: HookArgs,
    answered: Answered,
    env: Arc<HostEnv>,
    env_reads: EnvReads,
    log: Arc<TraceLog>,
    trace_id: String,
    started: i64,
    bypassed: bool,
    /// Calls the worker answered before, whose reads count toward a first entry.
    earlier: Vec<(CallReads, i64)>,
    worker: Arc<Worker>,
    generation: u32,
    /// The createNodes call it answers.
    nodes: Option<Arc<NodesCall>>,
}

impl GraphRecording {
    async fn store(self, handed_over: HandOver) {
        let (cache, slot, bypassed) = (self.cache.clone(), self.args.slot(), self.bypassed);
        let (worker, nodes, started) = (self.worker.clone(), self.nodes.clone(), self.started);
        let own = self.reads().await;
        let stamp = match own.clone() {
            Some(own) => blocking(move || self.store_reads(own, handed_over))
                .await
                .flatten(),
            None => None,
        };
        if stamp.is_none() {
            // The call may have filled the plugin's caches with results whose reads no
            // entry holds. `can_carry_forward` notices caches that were rewritten.
            blocking(move || cache.forget(slot)).await;
        }
        worker.run.record(
            own.filter(|_| bypassed && stamp.is_some())
                .map(|own| (own, started)),
        );
        if let Some(nodes) = nodes {
            *lock(&nodes.stamp) = stamp;
        }
    }

    /// What the call read, or `None` when it may be incomplete.
    async fn reads(&self) -> Option<CallReads> {
        let (cache, slot) = (self.cache.clone(), self.args.slot());
        let read = self.log.log.take_call(self.trace_id.clone()).await.ok();
        for reason in read.iter().flat_map(|read| &read.distrusted) {
            cache.log(slot, format!("untraced: {reason}"));
        }
        let Some(trace) = read.and_then(|read| read.trace) else {
            cache.log(slot, "not caching: the read trace is incomplete");
            if self.bypassed {
                blocking(move || cache.record_unstored(slot, true)).await;
            }
            return None;
        };
        if !env_held(&self.worker, self.generation) {
            cache.log(
                slot,
                "not caching: the environment changed before its trace was read",
            );
            return None;
        }
        Some(CallReads {
            trace,
            env: self.env_reads.clone(),
            load_started: self.worker.run.load_started,
        })
    }

    fn store_reads(self, mut reads: CallReads, handed_over: HandOver) -> Option<String> {
        for (call, started) in &self.earlier {
            reads.trace.add_earlier(&call.trace, *started);
            reads.env.merge(&call.env);
        }
        let recording = Recording {
            reads,
            started: self.started,
            bypassed_plugin_caches: self.bypassed,
            handed_over,
        };
        self.cache
            .store(&self.args, self.answered, &self.env, recording)
    }
}

/// Whether the worker started under the env a cache key counts now: no client env
/// changed since `generation`, and the worker started then.
fn env_held(worker: &Worker, generation: u32) -> bool {
    client_env_generation() == generation && worker.run.env_generation == generation
}

fn hook_of(args: &HookArgs) -> PluginHook {
    match args {
        HookArgs::CreateNodes { .. } => PluginHook::CreateNodes,
        HookArgs::CreateDependencies { .. } => PluginHook::CreateDependencies,
        HookArgs::CreateMetadata { .. } => PluginHook::CreateMetadata,
    }
}

/// Runs `work` where it may block. `None` when it panicked.
async fn blocking<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> Option<T> {
    tokio::task::spawn_blocking(work)
        .await
        .inspect_err(|e| debug!("[isolated-plugin] the plugin cache failed: {e}"))
        .ok()
}

fn settle(reply: Result<Reply, oneshot::error::RecvError>) -> Reply {
    reply.unwrap_or_else(|_| Err(IsolatedPluginClientError::NotConnected.into()))
}

/// Node's `connect EACCES <path>`, which the TS client puts in its message.
fn describe_connect_error(error: &io::Error, socket_path: &std::path::Path) -> String {
    let code = match error.raw_os_error() {
        Some(1) => "EPERM",
        _ => "EACCES",
    };
    format!("connect {code} {}", socket_path.display())
}
