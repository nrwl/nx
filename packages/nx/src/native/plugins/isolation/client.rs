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

use super::error::{Failure, IsolatedPluginClientError, WorkerExit};
use super::frames::{
    Incoming, expect_result, load_result, offered_hooks, read_incoming, require_message_pack,
};
use super::launcher::{
    IsolatedPluginLauncher, LaunchError, SocketPathSource, with_message_pack_env,
};
use super::lifecycle::{Lifecycle, PluginHook, PluginPhase};
use super::messages::{
    CreateDependenciesPayload, CreateMetadataPayload, CreateNodesPayload, CreateNodesResults,
    EnvMutations, Envelope, HookFrame, HookOutcome, MaybeStubbedPostTasksExecutionContext,
    PluginWorkerLoadPayload, PluginWorkerLoadResult, PluginWorkerRequest,
    PostTasksExecutionPayload, PreTasksExecutionPayload,
};
use super::shutdown::ShutdownTimer;
use super::turns::{Turn, Turns};
use super::worker::{Answer, LiveWorker, Reply, Worker, WorkerSlot, lock};
use crate::native::config::nx_json::PluginConfiguration;
pub use crate::native::daemon::client::LogHandler;
use crate::native::ipc::connection::Connection;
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

pub struct IsolatedPluginClientOptions {
    /// The resolved plugin name, replaced by the one the worker loads.
    pub name: String,
    /// The plugin's `nx.json` entry.
    pub plugin: PluginConfiguration,
    pub root: String,
    pub plugin_path: String,
    pub should_register_ts_transpiler: bool,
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
    /// The hooks the current worker offers.
    offered: Mutex<Vec<PluginHook>>,
    lifecycle: Mutex<Option<Lifecycle>>,
    shutdown_timer: ShutdownTimer,
    /// Requests that hold the worker up.
    pending: AtomicUsize,
    next_tx: AtomicU64,
    turns: Turns,
    released: AtomicBool,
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
                name: RwLock::new(options.name.clone()),
                options,
                hooks,
                worker: WorkerSlot::default(),
                offered: Mutex::default(),
                lifecycle: Mutex::default(),
                shutdown_timer: ShutdownTimer::default(),
                pending: AtomicUsize::new(0),
                next_tx: AtomicU64::new(0),
                turns: Turns::default(),
                released: AtomicBool::new(false),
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

    /// Starts the first worker and reads what the plugin offers. A failure
    /// shuts the worker down: a timed-out one is still running.
    pub async fn load(&self) -> Result<PluginWorkerLoadResult, Failure> {
        let result = match self.spawn_and_connect().await {
            Ok((_, result)) => result,
            Err(failure) => {
                self.shutdown();
                return Err(failure);
            }
        };
        let hooks = offered_hooks(&result);
        let lifecycle = Lifecycle::new(&hooks);
        let shutdown_now = lifecycle.should_shutdown_immediately();
        *self.inner.name.write().unwrap_or_else(|e| e.into_inner()) = result.name.clone();
        *lock(&self.inner.offered) = hooks;
        *lock(&self.inner.lifecycle) = Some(lifecycle);
        self.inner
            .shutdown_timer
            .bind(tokio::runtime::Handle::current());
        if shutdown_now {
            self.shutdown();
        }
        Ok(result)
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
        let request = PluginWorkerRequest::CreateNodes {
            payload: CreateNodesPayload {
                config_files,
                context,
            },
        };
        let outcome = self.call_hook(PluginHook::CreateNodes, standalone, request);
        async move { Ok(outcome.await?.map(|o| o.result.unwrap_or_default())) }
    }

    pub fn create_dependencies(
        &self,
        context: Arc<CreateDependenciesContext>,
    ) -> impl Future<Output = Result<Option<Relayed<Vec<RawProjectGraphDependency>>>, Failure>>
    + Send
    + use<> {
        let request = PluginWorkerRequest::CreateDependencies {
            payload: CreateDependenciesPayload { context },
        };
        let outcome = self.call_hook(PluginHook::CreateDependencies, false, request);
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
        let request = PluginWorkerRequest::CreateMetadata {
            payload: CreateMetadataPayload { graph, context },
        };
        let outcome = self.call_hook(PluginHook::CreateMetadata, false, request);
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

    /// Runs one hook inside its lifecycle session. Its turn is taken before
    /// the future is first polled.
    fn call_hook(
        &self,
        hook: PluginHook,
        standalone: bool,
        request: PluginWorkerRequest,
    ) -> impl Future<Output = Result<Option<HookOutcome>, Failure>> + Send + use<> {
        let client = self.clone();
        let turn = self.inner.turns.take();
        async move {
            client.with_lifecycle(|lifecycle| lifecycle.enter(hook, standalone))?;
            client.inner.shutdown_timer.cancel();
            let result = client.run_hook(hook, request, turn).await;
            if client.with_lifecycle(|lifecycle| lifecycle.exit(hook, standalone))? {
                client.schedule_shutdown(hook);
            }
            result
        }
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

    async fn run_hook(
        &self,
        hook: PluginHook,
        request: PluginWorkerRequest,
        turn: Turn,
    ) -> Result<Option<HookOutcome>, Failure> {
        let pending = self.hold_worker();
        let result = self.answer_hook(hook, request, turn).await;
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
        if !lock(&self.inner.offered).contains(&hook) {
            turn.wait().await;
            return Ok(None);
        }
        let sent = request.kind();
        let (kind, answer) = self.send_request(&worker, request, Some(turn)).await?;
        expect_result(sent, &kind)?;
        self.hook_outcome(sent, answer).map(Some)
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
                result
            }
            .boxed()
            .shared()
        });
        let connecting = match live {
            LiveWorker::Running(worker) => return Ok(worker),
            LiveWorker::Starting(connecting) => connecting,
        };
        let (worker, result) = connecting.await?;
        *lock(&self.inner.offered) = offered_hooks(&result);
        Ok(worker)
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
    /// once it loads.
    pub async fn set_worker_env(&self, env: HashMap<String, String>) -> Result<(), Failure> {
        if let Some(connecting) = self.inner.worker.starting() {
            connecting.await?;
        }
        let _pending = self.hold_worker();
        let Some(worker) = self.inner.worker.live() else {
            return Ok(());
        };
        let request = PluginWorkerRequest::SetWorkerEnv {
            payload: with_message_pack_env(env),
        };
        let (kind, answer) = self.send_request(&worker, request, None).await?;
        expect_result("setWorkerEnv", &kind)?;
        self.hook_outcome("setWorkerEnv", answer).map(drop)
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
    /// its output. Requests in flight still take a reply that arrives. A
    /// worker still starting is left to the hook call waiting for it.
    pub fn shutdown(&self) {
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
        let process = self.inner.options.launcher.spawn().map_err(|e| match e {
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

        let worker = Arc::new(Worker::new(pid));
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

        let loaded = self.load_plugin(&worker, name).await;
        if loaded.is_ok() {
            self.inner.worker.mark_loaded(&worker);
        } else {
            // A worker that failed to load may still be running.
            self.inner.worker.mark_unusable(&worker);
            worker.close();
        }
        loaded.map(|result| (worker, result))
    }

    async fn load_plugin(
        &self,
        worker: &Arc<Worker>,
        name: String,
    ) -> Result<PluginWorkerLoadResult, Failure> {
        let request = PluginWorkerRequest::Load {
            payload: PluginWorkerLoadPayload {
                plugin: self.inner.options.plugin.clone(),
                root: self.inner.options.root.clone(),
                name,
                plugin_path: self.inner.options.plugin_path.clone(),
                should_register_ts_transpiler: self.inner.options.should_register_ts_transpiler,
            },
        };
        let (kind, answer) = self.send_request(worker, request, None).await?;
        expect_result("load", &kind)?;
        let Answer::Frame(frame) = answer else {
            return Err(
                IsolatedPluginClientError::UnexpectedResult("Expected loadResult".into()).into(),
            );
        };
        load_result(&frame, self.inner.options.max_message_size)
    }

    /// Polls the worker's socket until it answers, the worker exits, or the
    /// operating system refuses the connection, which retrying cannot change.
    async fn connect(
        &self,
        socket_path: &Path,
        name: &str,
        mut exited: watch::Receiver<Option<WorkerExit>>,
        kill: oneshot::Sender<()>,
    ) -> Result<Connection, Failure> {
        let early_exit = |exit: WorkerExit| IsolatedPluginClientError::ExitedBeforeConnect {
            name: name.to_string(),
            exit,
        };
        for _ in 0..CONNECT_ATTEMPTS {
            tokio::select! {
                _ = tokio::time::sleep(CONNECT_DELAY) => {}
                Ok(exit) = exited.wait_for(Option::is_some) => {
                    return Err(early_exit(exit.clone().expect("waited for an exit")).into());
                }
            }
            if let Some(exit) = exited.borrow().clone() {
                return Err(early_exit(exit).into());
            }
            match Connection::dial(socket_path).await {
                Ok(connection) => return Ok(connection),
                Err(e) if e.kind() == io::ErrorKind::PermissionDenied => {
                    // Left running, it would report its own connect timeout
                    // into whatever this process prints by then.
                    let _ = kill.send(());
                    return Err(IsolatedPluginClientError::ConnectRefused {
                        name: name.to_string(),
                        detail: describe_connect_error(&e, socket_path),
                    }
                    .into());
                }
                Err(_) => {}
            }
        }
        Err(IsolatedPluginClientError::StartFailed {
            name: name.to_string(),
        }
        .into())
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
    /// `turn` is freed once the request is written.
    async fn send_request(
        &self,
        worker: &Arc<Worker>,
        request: PluginWorkerRequest,
        mut turn: Option<Turn>,
    ) -> Result<(String, Answer), Failure> {
        let kind = request.kind();
        let name = self.name();
        let pid = worker.pid.map(|p| p.to_string()).unwrap_or_default();
        let n = self.inner.next_tx.fetch_add(1, Ordering::Relaxed);
        let tx = format!("{name}:{pid}:{kind}:{n}");
        let frame = self.encode(&request, &tx)?;
        drop(request);
        let mut receiver = worker.expect(tx.clone());
        let deadline = Instant::now() + self.inner.options.message_timeout;
        let timed_out = || IsolatedPluginClientError::Timeout(self.timeout_message(kind, &name));

        let send = async {
            if let Some(turn) = &mut turn {
                turn.wait().await;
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
                // Shut down on purpose: requests already sent may still answer.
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
                let module = match &self.inner.options.plugin {
                    PluginConfiguration::Name(module) => module,
                    PluginConfiguration::Expanded(expanded) => &expanded.plugin,
                };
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
