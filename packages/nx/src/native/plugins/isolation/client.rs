//! The client side of one isolated plugin, with the behavior of
//! `isolation/isolated-plugin.ts`: it spawns the worker, connects to its
//! socket, routes results by `tx`, and stops and restarts the worker as the
//! plugin's lifecycle allows.

use futures::FutureExt;
use futures::future::{BoxFuture, Shared};
use interprocess::local_socket::tokio::{RecvHalf, SendHalf, prelude::*};
use interprocess::local_socket::{GenericFilePath, ToFsName};
use serde::de::IgnoredAny;
use std::collections::HashMap;
use std::io;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::sync::{oneshot, watch};
use tokio::task::AbortHandle;
use tracing::debug;

use super::error::{Failure, IsolatedPluginClientError, WorkerExit};
use super::lifecycle::{Lifecycle, PluginHook, PluginPhase};
use super::messages::{
    CreateDependenciesPayload, CreateMetadataPayload, CreateNodesPayload, CreateNodesResults,
    EMIT_LOG, EmitLog, Envelope, HookFrame, HookOutcome, MaybeStubbedPostTasksExecutionContext,
    PluginWorkerLoadPayload, PluginWorkerLoadResult, PluginWorkerRequest,
    PostTasksExecutionPayload, PreTasksExecutionPayload, ResultFrame, is_result_type,
};
use crate::native::daemon::messages::EmitLogLevel;
use crate::native::ipc::framing::{
    Format, FrameError, describe_head, deserialize, deserialize_seed, format_of, read_frame,
};
use crate::native::ipc::message_pack;
use crate::native::ipc::value::DaemonValue;
use crate::native::models::nx_json::PluginConfiguration;
use crate::native::models::plugins::{
    CreateDependenciesContext, CreateMetadataContext, CreateNodesContext, PreTasksExecutionContext,
    ProjectsMetadata, RawProjectGraphDependency,
};
use crate::native::models::project_graph::ProjectGraph;
use indexmap::IndexMap;

const TIMEOUT_MINUTES: u64 = 10;
pub const MESSAGE_TIMEOUT: Duration = Duration::from_secs(60 * TIMEOUT_MINUTES);
/// Node's longest timer, which `NX_PLUGIN_NO_TIMEOUTS` uses in the TS client.
pub const NO_TIMEOUT: Duration = Duration::from_millis(2_147_483_647);
const TIMEOUT_HINT: &str =
    "As a last resort, you can set NX_PLUGIN_NO_TIMEOUTS=true to bypass this timeout.";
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
    pub worker: WorkerTemplate,
    /// A fresh socket path for each worker the client starts.
    pub socket_path: SocketPathSource,
}

/// How to start a worker. Each spawn puts a fresh socket path into `args` at
/// `socket_arg`.
#[derive(Debug, Clone)]
pub struct WorkerTemplate {
    pub program: String,
    pub args: Vec<String>,
    pub socket_arg: usize,
    pub cwd: PathBuf,
}

/// Fails with why no socket path could be had.
pub type SocketPathSource = Arc<dyn Fn() -> Result<PathBuf, String> + Send + Sync>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OutputStream {
    Stdout,
    Stderr,
}

pub type LogHandler = Arc<dyn Fn(EmitLogLevel, String) + Send + Sync>;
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

type Reply = Result<(String, Answer), Failure>;

/// A result as the reader passes it on: decoded when its frame read in one
/// pass, or the frame for the caller to read.
enum Answer {
    Frame(Vec<u8>),
    Hook(Box<HookOutcome>),
}
type Connecting = Shared<BoxFuture<'static, Result<PluginWorkerLoadResult, Failure>>>;

struct Worker {
    pid: Option<u32>,
    /// Dropped to end the connection. Writes take `write_lock` so frames
    /// never interleave.
    writer: Mutex<Option<Arc<SendHalf>>>,
    write_lock: tokio::sync::Mutex<()>,
    responses: Mutex<HashMap<String, oneshot::Sender<Reply>>>,
    forwarding: AtomicBool,
    /// Shut down on purpose: its exit is expected.
    closed: AtomicBool,
    reader: Mutex<Option<AbortHandle>>,
}

impl Worker {
    fn new(pid: Option<u32>) -> Self {
        Self {
            pid,
            writer: Mutex::new(None),
            write_lock: tokio::sync::Mutex::new(()),
            responses: Mutex::new(HashMap::new()),
            forwarding: AtomicBool::new(true),
            closed: AtomicBool::new(false),
            reader: Mutex::new(None),
        }
    }

    fn fail_pending(&self, failure: Failure) -> usize {
        let pending: Vec<_> = lock(&self.responses).drain().collect();
        let count = pending.len();
        for (_, sender) in pending {
            let _ = sender.send(Err(failure.clone()));
        }
        count
    }

    fn disconnect(&self) {
        lock(&self.writer).take();
        if let Some(reader) = lock(&self.reader).take() {
            reader.abort();
        }
    }
}

#[derive(Default)]
struct State {
    name: String,
    worker: Option<Arc<Worker>>,
    alive: bool,
    released: bool,
    connecting: Option<(u64, Connecting)>,
    generation: u64,
    worker_hooks: Vec<PluginHook>,
    lifecycle: Option<Lifecycle>,
    pending: usize,
    next_tx: u64,
    runtime: Option<tokio::runtime::Handle>,
    shutdown_timer: Option<(u64, AbortHandle)>,
    next_timer: u64,
    /// What the next worker starts with.
    spawn_env: HashMap<String, String>,
}

struct Inner {
    options: IsolatedPluginClientOptions,
    hooks: IsolatedPluginClientHooks,
    state: Mutex<State>,
}

#[derive(Clone)]
pub struct IsolatedPluginClient {
    inner: Arc<Inner>,
}

impl IsolatedPluginClient {
    pub fn new(
        options: IsolatedPluginClientOptions,
        hooks: IsolatedPluginClientHooks,
        spawn_env: HashMap<String, String>,
    ) -> Self {
        let state = State {
            name: options.name.clone(),
            spawn_env,
            ..State::default()
        };
        Self {
            inner: Arc::new(Inner {
                options,
                hooks,
                state: Mutex::new(state),
            }),
        }
    }

    fn state(&self) -> MutexGuard<'_, State> {
        lock(&self.inner.state)
    }

    pub fn alive(&self) -> bool {
        self.state().alive
    }

    pub fn pid(&self) -> Option<u32> {
        self.state().worker.as_ref().and_then(|w| w.pid)
    }

    /// Starts the first worker and reads what the plugin offers. A failure
    /// shuts the worker down: a timed-out one is still running.
    pub async fn load(&self) -> Result<PluginWorkerLoadResult, Failure> {
        let result = match self.spawn_and_connect().await {
            Ok(result) => result,
            Err(failure) => {
                self.shutdown();
                return Err(failure);
            }
        };
        let hooks = offered_hooks(&result);
        let lifecycle = Lifecycle::new(&hooks);
        let shutdown_now = lifecycle.should_shutdown_immediately();
        {
            let mut state = self.state();
            state.name = result.name.clone();
            state.worker_hooks = hooks;
            state.lifecycle = Some(lifecycle);
            state.runtime = Some(tokio::runtime::Handle::current());
        }
        if shutdown_now {
            self.shutdown();
        }
        Ok(result)
    }

    /// `None` from a hook means the worker no longer offers it, as a respawn
    /// under a changed env can do. A `standalone` call opens and closes a
    /// graph session of its own, for when no `createDependencies` follows.
    pub async fn create_nodes(
        &self,
        config_files: Vec<String>,
        context: CreateNodesContext,
        standalone: bool,
    ) -> Result<Option<CreateNodesResults>, Failure> {
        let request = PluginWorkerRequest::CreateNodes {
            payload: CreateNodesPayload {
                config_files,
                context,
            },
        };
        let outcome = self
            .call_hook(PluginHook::CreateNodes, standalone, request)
            .await?;
        Ok(outcome.map(|o| o.result.unwrap_or_default()))
    }

    pub async fn create_dependencies(
        &self,
        context: Arc<CreateDependenciesContext>,
    ) -> Result<Option<Vec<RawProjectGraphDependency>>, Failure> {
        let request = PluginWorkerRequest::CreateDependencies {
            payload: CreateDependenciesPayload { context },
        };
        let outcome = self
            .call_hook(PluginHook::CreateDependencies, false, request)
            .await?;
        Ok(outcome.map(|o| o.dependencies.unwrap_or_default()))
    }

    pub async fn create_metadata(
        &self,
        graph: Arc<ProjectGraph>,
        context: CreateMetadataContext,
    ) -> Result<Option<ProjectsMetadata>, Failure> {
        let request = PluginWorkerRequest::CreateMetadata {
            payload: CreateMetadataPayload { graph, context },
        };
        let outcome = self
            .call_hook(PluginHook::CreateMetadata, false, request)
            .await?;
        Ok(outcome.map(|o| o.metadata.unwrap_or_default()))
    }

    pub async fn pre_tasks_execution(
        &self,
        context: PreTasksExecutionContext,
    ) -> Result<Option<IndexMap<String, String>>, Failure> {
        let request = PluginWorkerRequest::PreTasksExecution {
            payload: PreTasksExecutionPayload { context },
        };
        let outcome = self
            .call_hook(PluginHook::PreTasksExecution, false, request)
            .await?;
        Ok(outcome.map(|o| o.mutations.unwrap_or_default()))
    }

    pub async fn post_tasks_execution(
        &self,
        context: MaybeStubbedPostTasksExecutionContext,
    ) -> Result<(), Failure> {
        let request = PluginWorkerRequest::PostTasksExecution {
            payload: PostTasksExecutionPayload { context },
        };
        self.call_hook(PluginHook::PostTasksExecution, false, request)
            .await
            .map(drop)
    }

    /// Runs one hook inside its lifecycle session.
    async fn call_hook(
        &self,
        hook: PluginHook,
        standalone: bool,
        request: PluginWorkerRequest,
    ) -> Result<Option<HookOutcome>, Failure> {
        self.with_lifecycle(|lifecycle| lifecycle.enter(hook, standalone))?;
        self.cancel_scheduled_shutdown();
        let result = self.run_hook(hook, request).await;
        if self.with_lifecycle(|lifecycle| lifecycle.exit(hook, standalone))? {
            self.schedule_shutdown(hook);
        }
        result
    }

    fn with_lifecycle<T>(
        &self,
        f: impl FnOnce(&mut Lifecycle) -> Result<T, String>,
    ) -> Result<T, Failure> {
        let mut state = self.state();
        let lifecycle = state
            .lifecycle
            .as_mut()
            .ok_or(IsolatedPluginClientError::NotConnected)?;
        f(lifecycle).map_err(|e| IsolatedPluginClientError::Lifecycle(e).into())
    }

    async fn run_hook(
        &self,
        hook: PluginHook,
        request: PluginWorkerRequest,
    ) -> Result<Option<HookOutcome>, Failure> {
        self.ensure_alive().await?;
        let offered = self.state().worker_hooks.contains(&hook);
        let result = if offered {
            let sent = request.kind();
            match self.send_request(request, true).await {
                Ok((kind, answer)) => expect_result(sent, &kind)
                    .and_then(|()| self.hook_outcome(sent, answer))
                    .map(Some),
                Err(failure) => Err(failure),
            }
        } else {
            Ok(None)
        };
        // A released plugin still answers, then shuts its worker straight
        // back down.
        if self.state().released {
            self.shutdown_if_inactive(hook);
        }
        result
    }

    /// Restarts a stopped worker. Concurrent callers share one restart, and a
    /// failed one is retried by the next caller.
    async fn ensure_alive(&self) -> Result<(), Failure> {
        let connecting = {
            let mut state = self.state();
            if state.alive {
                return Ok(());
            }
            match &state.connecting {
                Some((_, connecting)) => connecting.clone(),
                None => {
                    debug!("[plugin-client] restarting worker for \"{}\"", state.name);
                    state.generation += 1;
                    let generation = state.generation;
                    let client = self.clone();
                    let connecting = async move {
                        let result = client.spawn_and_connect().await;
                        if result.is_err() {
                            let mut state = client.state();
                            if matches!(&state.connecting, Some((g, _)) if *g == generation) {
                                state.connecting = None;
                            }
                        }
                        result
                    }
                    .boxed()
                    .shared();
                    state.connecting = Some((generation, connecting.clone()));
                    connecting
                }
            }
        };
        let result = connecting.await?;
        self.state().worker_hooks = offered_hooks(&result);
        Ok(())
    }

    /// Forwards `env` to a running worker. A worker still starting gets it
    /// once it loads. The next worker the client starts gets `spawn_env`.
    pub async fn set_worker_env(
        &self,
        env: HashMap<String, String>,
        spawn_env: HashMap<String, String>,
    ) -> Result<(), Failure> {
        let connecting = {
            let mut state = self.state();
            state.spawn_env = spawn_env;
            (!state.alive)
                .then(|| state.connecting.as_ref().map(|(_, c)| c.clone()))
                .flatten()
        };
        if let Some(connecting) = connecting {
            connecting.await?;
        }
        if !self.alive() {
            return Ok(());
        }
        let request = PluginWorkerRequest::SetWorkerEnv {
            payload: with_message_pack_env(env),
        };
        let (kind, answer) = self.send_request(request, true).await?;
        expect_result("setWorkerEnv", &kind)?;
        self.hook_outcome("setWorkerEnv", answer).map(drop)
    }

    /// A hook's typed result. The error a plugin threw comes back as the
    /// value the worker sent; a result off its TS type is refused whole.
    fn hook_outcome(&self, sent: &str, answer: Answer) -> Result<HookOutcome, Failure> {
        let payload = match answer {
            Answer::Hook(outcome) => *outcome,
            Answer::Frame(frame) => {
                deserialize::<HookFrame>(&frame, self.inner.options.max_message_size)
                    .map_err(|e| {
                        IsolatedPluginClientError::UnexpectedResult(format!(
                            "Plugin worker \"{}\" sent a {sent} result Nx could not read: {e}",
                            self.state().name,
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
        let shut_down = self
            .state()
            .lifecycle
            .as_mut()
            .is_some_and(|lifecycle| lifecycle.notify_phase_aborted(phase, last_completed));
        if shut_down {
            self.schedule_shutdown(last_completed);
        }
    }

    /// Shuts down for good: a later hook still answers, then stops the
    /// worker again.
    pub fn dispose(&self) {
        self.state().released = true;
        self.shutdown();
    }

    /// Ends the connection, which the worker exits on, and stops forwarding
    /// its output. Requests in flight still take a reply that arrives.
    pub fn shutdown(&self) {
        self.cancel_scheduled_shutdown();
        let worker = {
            let mut state = self.state();
            state.alive = false;
            state.connecting = None;
            state.worker.take()
        };
        let Some(worker) = worker else { return };
        worker.closed.store(true, Ordering::SeqCst);
        worker.forwarding.store(false, Ordering::SeqCst);
        lock(&worker.writer).take();
        // A named pipe stays open until both halves are gone.
        #[cfg(windows)]
        worker.disconnect();
    }

    /// Shuts the worker down after the grace period, unless a hook call comes
    /// first. The timer does not keep Node running: the worker exits on its
    /// own once this process closes its socket.
    fn schedule_shutdown(&self, hook: PluginHook) {
        let mut state = self.state();
        if let Some((_, timer)) = state.shutdown_timer.take() {
            timer.abort();
        }
        let Some(runtime) = state.runtime.clone() else {
            drop(state);
            self.shutdown_if_inactive(hook);
            return;
        };
        state.next_timer += 1;
        let id = state.next_timer;
        let client = self.clone();
        let grace = self.inner.options.shutdown_grace;
        let timer = runtime.spawn(async move {
            tokio::time::sleep(grace).await;
            let due = {
                let mut state = client.state();
                let due = matches!(state.shutdown_timer, Some((current, _)) if current == id);
                if due {
                    state.shutdown_timer = None;
                }
                due
            };
            if due {
                client.shutdown_if_inactive(hook);
            }
        });
        state.shutdown_timer = Some((id, timer.abort_handle()));
    }

    fn cancel_scheduled_shutdown(&self) {
        if let Some((_, timer)) = self.state().shutdown_timer.take() {
            timer.abort();
        }
    }

    fn shutdown_if_inactive(&self, hook: PluginHook) {
        let (pending, name) = {
            let state = self.state();
            (state.pending, state.name.clone())
        };
        if pending > 0 {
            debug!(
                "[isolated-plugin] worker for \"{name}\" has {pending} pending request(s), not shutting down yet"
            );
            return;
        }
        debug!(
            "[isolated-plugin] shutting down worker for \"{name}\" after {}",
            hook.name()
        );
        self.shutdown();
    }

    async fn spawn_and_connect(&self) -> Result<PluginWorkerLoadResult, Failure> {
        let (name, env) = {
            let state = self.state();
            (state.name.clone(), state.spawn_env.clone())
        };
        let socket_path = (self.inner.options.socket_path)().map_err(|detail| {
            IsolatedPluginClientError::SocketPath {
                name: name.clone(),
                detail,
            }
        })?;
        let mut child = command(&self.inner.options.worker, &socket_path, &env)
            .spawn()
            .map_err(|e| {
                debug!("[isolated-plugin] could not spawn worker for \"{name}\": {e}");
                IsolatedPluginClientError::StartFailed { name: name.clone() }
            })?;
        let pid = child.id();
        debug!(
            "[isolated-plugin] spawned worker for \"{name}\" (pid: {pid:?}, socket: {})",
            socket_path.display()
        );
        if let (Some(pid), Some(on_spawned)) = (pid, &self.inner.hooks.on_spawned) {
            on_spawned(pid);
        }

        let worker = Arc::new(Worker::new(pid));
        if let Some(stdout) = child.stdout.take() {
            self.forward(stdout, OutputStream::Stdout, &worker);
        }
        if let Some(stderr) = child.stderr.take() {
            self.forward(stderr, OutputStream::Stderr, &worker);
        }
        let (exited, kill) = watch_exit(child);

        let stream = self
            .connect(&socket_path, &name, exited.clone(), kill)
            .await?;
        debug!("[isolated-plugin] connected to worker for \"{name}\" (pid: {pid:?})");
        let (reader, writer) = stream.split();
        widen_socket_buffers(&writer);
        *lock(&worker.writer) = Some(Arc::new(writer));
        self.state().worker = Some(worker.clone());
        self.read_frames(reader, &worker);
        self.on_exit(exited, &worker);

        let request = PluginWorkerRequest::Load {
            payload: PluginWorkerLoadPayload {
                plugin: self.inner.options.plugin.clone(),
                root: self.inner.options.root.clone(),
                name,
                plugin_path: self.inner.options.plugin_path.clone(),
                should_register_ts_transpiler: self.inner.options.should_register_ts_transpiler,
            },
        };
        let (kind, answer) = self.send_request(request, false).await?;
        expect_result("load", &kind)?;
        let Answer::Frame(frame) = answer else {
            return Err(
                IsolatedPluginClientError::UnexpectedResult("Expected loadResult".into()).into(),
            );
        };
        let result = load_result(&frame, self.inner.options.max_message_size)?;
        let mut state = self.state();
        if state
            .worker
            .as_ref()
            .is_some_and(|w| Arc::ptr_eq(w, &worker))
        {
            state.alive = true;
        }
        Ok(result)
    }

    /// Polls the worker's socket until it answers, the worker exits, or the
    /// operating system refuses the connection, which retrying cannot change.
    async fn connect(
        &self,
        socket_path: &Path,
        name: &str,
        mut exited: watch::Receiver<Option<WorkerExit>>,
        kill: oneshot::Sender<()>,
    ) -> Result<LocalSocketStream, Failure> {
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
            match dial(socket_path).await {
                Ok(stream) => return Ok(stream),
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
                let forwarding = worker
                    .upgrade()
                    .is_some_and(|w| w.forwarding.load(Ordering::SeqCst));
                if let (true, Some(on_output)) = (forwarding, &on_output) {
                    on_output(stream, buffer[..read].to_vec());
                }
            }
        });
    }

    fn read_frames(&self, reader: RecvHalf, worker: &Arc<Worker>) {
        let client = self.clone();
        let worker_ref = Arc::downgrade(worker);
        let max = self.inner.options.max_message_size;
        let task = tokio::spawn(async move {
            let mut reader = BufReader::new(reader);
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
        *lock(&worker.reader) = Some(task.abort_handle());
    }

    fn on_frame(&self, worker: &Worker, frame: Vec<u8>) {
        let max = self.inner.options.max_message_size;
        if let Ok(Some(read)) = deserialize_seed(&frame, max, OnePass) {
            match read {
                OnePassFrame::Hook { kind, tx, outcome } => {
                    if let Some(sender) = lock(&worker.responses).remove(&tx) {
                        let _ = sender.send(Ok((kind, Answer::Hook(outcome))));
                    }
                    return;
                }
                OnePassFrame::Other => {}
            }
        }
        let (kind, tx) = match skim(&frame) {
            Ok(Some(fields)) => fields,
            Ok(None) => return,
            Err(error) => {
                let name = self.state().name.clone();
                self.print_error(format!(
                    "[plugin-client] \"{name}\" sent a message that could not be parsed: {error}\nReceived: {}",
                    describe_head(&frame, 300)
                ));
                return;
            }
        };
        if kind == EMIT_LOG {
            if let (Ok(log), Some(on_log)) = (
                deserialize::<EmitLog>(&frame, max),
                &self.inner.hooks.on_log,
            ) {
                on_log(log.level, log.message);
            }
            return;
        }
        if !is_result_type(&kind) {
            return;
        }
        let Some(tx) = tx else { return };
        if let Some(sender) = lock(&worker.responses).remove(&tx) {
            let _ = sender.send(Ok((kind, Answer::Frame(frame))));
        }
    }

    /// The worker may still be running: it is the stream that failed.
    fn on_framing_failure(&self, worker: &Arc<Worker>, error: FrameError) {
        let name = self.state().name.clone();
        let message = format!(
            "Plugin worker \"{name}\" sent a message the host could not read, so its connection was dropped. {error}"
        );
        self.mark_unusable(worker);
        worker.disconnect();
        if worker.fail_pending(IsolatedPluginClientError::Framing(message.clone()).into()) == 0 {
            self.print_error(message);
        }
    }

    fn on_exit(&self, mut exited: watch::Receiver<Option<WorkerExit>>, worker: &Arc<Worker>) {
        let client = self.clone();
        let worker = worker.clone();
        tokio::spawn(async move {
            let Ok(exit) = exited.wait_for(Option::is_some).await.map(|e| e.clone()) else {
                return;
            };
            if worker.closed.load(Ordering::SeqCst) {
                return;
            }
            client.mark_unusable(&worker);
            let name = client.state().name.clone();
            worker.fail_pending(
                IsolatedPluginClientError::Exited {
                    name,
                    exit: exit.expect("waited for an exit"),
                }
                .into(),
            );
        });
    }

    /// Takes the worker out of service; the next hook call restarts it.
    fn mark_unusable(&self, worker: &Arc<Worker>) {
        worker.forwarding.store(false, Ordering::SeqCst);
        let mut state = self.state();
        if state
            .worker
            .as_ref()
            .is_some_and(|w| Arc::ptr_eq(w, worker))
        {
            state.alive = false;
            state.connecting = None;
        }
    }

    fn print_error(&self, message: String) {
        if let Some(on_output) = &self.inner.hooks.on_output {
            on_output(OutputStream::Stderr, format!("{message}\n").into_bytes());
        }
    }

    /// Sends `request` and waits for its result. `counted` requests hold the
    /// worker up: one is not shut down while they are pending. The request is
    /// freed while the worker works, not after it answers.
    async fn send_request(
        &self,
        request: PluginWorkerRequest,
        counted: bool,
    ) -> Result<(String, Answer), Failure> {
        let kind = request.kind();
        let (worker, tx, name) = {
            let mut state = self.state();
            let worker = state
                .worker
                .clone()
                .ok_or(IsolatedPluginClientError::NotConnected)?;
            let pid = worker.pid.map(|p| p.to_string()).unwrap_or_default();
            let tx = format!("{}:{pid}:{kind}:{}", state.name, state.next_tx);
            state.next_tx += 1;
            if counted {
                state.pending += 1;
            }
            (worker, tx, state.name.clone())
        };
        let (sender, receiver) = oneshot::channel();
        lock(&worker.responses).insert(tx.clone(), sender);

        let result = async {
            let frame = self.encode(&request, &tx)?;
            self.write(&worker, &frame).await?;
            drop(request);
            drop(frame);
            match tokio::time::timeout(self.inner.options.message_timeout, receiver).await {
                Ok(Ok(reply)) => reply,
                Ok(Err(_)) => Err(IsolatedPluginClientError::NotConnected.into()),
                Err(_) => Err(IsolatedPluginClientError::Timeout(
                    self.timeout_message(kind, &name),
                )
                .into()),
            }
        }
        .await;

        lock(&worker.responses).remove(&tx);
        if counted {
            self.state().pending -= 1;
        }
        result
    }

    async fn write(&self, worker: &Worker, frame: &Frame) -> Result<(), Failure> {
        let _turn = worker.write_lock.lock().await;
        let writer = lock(&worker.writer)
            .clone()
            .ok_or(IsolatedPluginClientError::NotConnected)?;
        (&*writer)
            .write_all(frame.bytes())
            .await
            .map_err(|e| IsolatedPluginClientError::Io(e.to_string()).into())
    }

    fn encode(&self, request: &PluginWorkerRequest, tx: &str) -> Result<Frame, Failure> {
        let envelope = Envelope {
            request,
            tx,
            workspace_root: &self.inner.options.workspace_root,
        };
        let mut bytes = vec![0u8; HEADER_ROOM];
        bytes.push(message_pack::MESSAGE_PACK_MARKER);
        message_pack::write_message(&mut bytes, &envelope)
            .map_err(|e| IsolatedPluginClientError::Io(e.to_string()))?;
        Ok(Frame::new(bytes))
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

/// Room ahead of a payload for its `NX_MSG_<length>:` header, so a frame
/// goes out in one write without copying the payload.
const HEADER_ROOM: usize = 32;

struct Frame {
    bytes: Vec<u8>,
    start: usize,
}

impl Frame {
    /// `bytes` is `HEADER_ROOM` bytes of room, then the payload.
    fn new(mut bytes: Vec<u8>) -> Self {
        let header = format!("NX_MSG_{}:", bytes.len() - HEADER_ROOM);
        let start = HEADER_ROOM - header.len();
        bytes[start..HEADER_ROOM].copy_from_slice(header.as_bytes());
        Self { bytes, start }
    }

    fn bytes(&self) -> &[u8] {
        &self.bytes[self.start..]
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

/// Makes the worker write MessagePack, the only format the client reads.
const MESSAGE_PACK_ENV: [(&str, &str); 2] = [
    ("NX_NATIVE_EXPERIMENT", "true"),
    ("NX_USE_BINARY_SERIALIZER", "true"),
];

/// The worker replaces its environment with this one, so it must keep
/// asking for MessagePack.
fn with_message_pack_env(mut env: HashMap<String, String>) -> HashMap<String, String> {
    env.extend(MESSAGE_PACK_ENV.map(|(k, v)| (k.to_owned(), v.to_owned())));
    env
}

/// The client reads only MessagePack, so a frame in another format comes from
/// a worker it cannot talk to.
fn require_message_pack(frame: &[u8]) -> Result<(), FrameError> {
    let format = match format_of(frame) {
        Format::MessagePack => return Ok(()),
        Format::Json => "JSON",
        Format::V8 => "v8-serialized",
    };
    Err(FrameError::Framing(format!(
        "It sent a {format} message; the native plugin client reads only MessagePack."
    )))
}

fn command(
    template: &WorkerTemplate,
    socket_path: &Path,
    env: &HashMap<String, String>,
) -> tokio::process::Command {
    let (before, after) = template
        .args
        .split_at(template.socket_arg.min(template.args.len()));
    let mut command = tokio::process::Command::new(&template.program);
    command
        .args(before)
        .arg(socket_path)
        .args(after)
        .env_clear()
        .envs(env)
        .envs(MESSAGE_PACK_ENV)
        .current_dir(&template.cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(false);
    // Its own process group, so a Ctrl-C meant for the client does not reach it.
    #[cfg(unix)]
    command.process_group(0);
    #[cfg(windows)]
    {
        const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW);
    }
    command
}

/// Reaps the worker whenever it exits and publishes how. Sending on the
/// returned channel kills it.
fn watch_exit(
    mut child: tokio::process::Child,
) -> (watch::Receiver<Option<WorkerExit>>, oneshot::Sender<()>) {
    let (exit_tx, exit_rx) = watch::channel(None);
    let (kill_tx, kill_rx) = oneshot::channel::<()>();
    tokio::spawn(async move {
        let status = tokio::select! {
            status = child.wait() => status,
            Ok(()) = kill_rx => {
                let _ = child.start_kill();
                child.wait().await
            }
        };
        let _ = exit_tx.send(Some(WorkerExit::of(status)));
    });
    (exit_rx, kill_tx)
}

/// A unix socket's buffers default to 8 KiB on macOS, so a large message
/// crosses in thousands of writes, each a wakeup for the task. Best effort:
/// the defaults still work.
#[cfg(unix)]
fn widen_socket_buffers(socket: &SendHalf) {
    use nix::sys::socket::{setsockopt, sockopt};
    const SOCKET_BUFFER: usize = 4 * 1024 * 1024;
    let SendHalf::UdSocket(socket) = socket;
    let _ = setsockopt(socket, sockopt::SndBuf, &SOCKET_BUFFER);
    let _ = setsockopt(socket, sockopt::RcvBuf, &SOCKET_BUFFER);
}

#[cfg(not(unix))]
fn widen_socket_buffers(_: &SendHalf) {}

async fn dial(socket_path: &std::path::Path) -> io::Result<LocalSocketStream> {
    let name = socket_path.to_fs_name::<GenericFilePath>()?;
    LocalSocketStream::connect(name).await
}

/// Node's `connect EACCES <path>`, which the TS client puts in its message.
fn describe_connect_error(error: &io::Error, socket_path: &std::path::Path) -> String {
    let code = match error.raw_os_error() {
        Some(1) => "EPERM",
        _ => "EACCES",
    };
    format!("connect {code} {}", socket_path.display())
}

/// A frame's top-level `type` and `tx`, or `None` for a frame that is no
/// message at all.
fn skim(frame: &[u8]) -> Result<Option<(String, Option<String>)>, String> {
    let [kind, tx] =
        message_pack::top_level_fields(frame, ["type", "tx"]).map_err(|e| e.to_string())?;
    let string = |field| match field {
        message_pack::Field::String(s) => Some(s),
        _ => None,
    };
    Ok(string(kind).map(|kind| (kind, string(tx))))
}

/// What one pass over a frame read. A hook result whose `type` precedes its
/// `payload`, as the worker writes it, is decoded on the way; anything else
/// is `Other`, and a frame the pass cannot read at all goes to `skim`.
enum OnePassFrame {
    Hook {
        kind: String,
        tx: String,
        outcome: Box<HookOutcome>,
    },
    Other,
}

struct OnePass;

impl<'de> serde::de::DeserializeSeed<'de> for OnePass {
    type Value = Option<OnePassFrame>;

    fn deserialize<D: serde::Deserializer<'de>>(
        self,
        deserializer: D,
    ) -> Result<Self::Value, D::Error> {
        deserializer.deserialize_map(self)
    }
}

impl<'de> serde::de::Visitor<'de> for OnePass {
    type Value = Option<OnePassFrame>;

    fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        f.write_str("a plugin worker message")
    }

    fn visit_map<A: serde::de::MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
        let mut kind: Option<String> = None;
        let mut tx = None;
        let mut outcome = None;
        while let Some(key) = map.next_key::<String>()? {
            match key.as_str() {
                "type" => {
                    kind = map
                        .next_value::<serde_json::Value>()?
                        .as_str()
                        .map(str::to_owned)
                }
                "tx" => {
                    tx = map
                        .next_value::<serde_json::Value>()?
                        .as_str()
                        .map(str::to_owned)
                }
                "payload" if kind.as_deref().is_some_and(is_hook_result_type) => {
                    outcome = Some(Box::new(map.next_value::<HookOutcome>()?));
                }
                _ => {
                    map.next_value::<IgnoredAny>()?;
                }
            }
        }
        Ok(Some(match (kind, tx, outcome) {
            (Some(kind), Some(tx), Some(outcome)) => OnePassFrame::Hook { kind, tx, outcome },
            _ => OnePassFrame::Other,
        }))
    }
}

fn is_hook_result_type(kind: &str) -> bool {
    kind != "loadResult" && is_result_type(kind)
}

fn expect_result(sent: &str, kind: &str) -> Result<(), Failure> {
    let expected = format!("{sent}Result");
    if kind == expected {
        Ok(())
    } else {
        Err(
            IsolatedPluginClientError::UnexpectedResult(format!("Expected {expected}, got {kind}"))
                .into(),
        )
    }
}

/// A failed load rejects with the error the worker sent.
fn load_result(
    frame: &[u8],
    max_message_size: Option<u64>,
) -> Result<PluginWorkerLoadResult, Failure> {
    let ResultFrame { payload } = deserialize(frame, max_message_size)
        .map_err(|e| Failure::Client(IsolatedPluginClientError::UnexpectedResult(e.to_string())))?;
    if payload.get("success").and_then(DaemonValue::as_bool) == Some(false) {
        return Err(Failure::Worker(
            payload.get("error").cloned().unwrap_or_default(),
        ));
    }
    payload
        .deserialize_into()
        .map_err(|e| IsolatedPluginClientError::UnexpectedResult(e.to_string()).into())
}

fn offered_hooks(result: &PluginWorkerLoadResult) -> Vec<PluginHook> {
    [
        (
            result
                .create_nodes_pattern
                .as_deref()
                .is_some_and(|p| !p.is_empty()),
            PluginHook::CreateNodes,
        ),
        (
            result.has_create_dependencies,
            PluginHook::CreateDependencies,
        ),
        (result.has_create_metadata, PluginHook::CreateMetadata),
        (
            result.has_pre_tasks_execution,
            PluginHook::PreTasksExecution,
        ),
        (
            result.has_post_tasks_execution,
            PluginHook::PostTasksExecution,
        ),
    ]
    .into_iter()
    .filter_map(|(offered, hook)| offered.then_some(hook))
    .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frames_a_payload_in_place() {
        let mut bytes = vec![0u8; HEADER_ROOM];
        bytes.extend_from_slice(br#"{"a":1}"#);
        assert_eq!(Frame::new(bytes).bytes(), br#"NX_MSG_7:{"a":1}"#);
    }

    fn one_pass(frame: &[u8]) -> Option<OnePassFrame> {
        deserialize_seed(frame, None, OnePass).ok().flatten()
    }

    fn packed(json: &[u8]) -> Vec<u8> {
        let value: DaemonValue = serde_json::from_slice(json).unwrap();
        message_pack::encode(&value).unwrap()
    }

    #[test]
    fn reads_a_hook_result_in_one_pass_when_its_type_comes_first() {
        let frame = packed(
            br#"{"type":"createDependenciesResult","payload":{"success":true,"dependencies":[{"type":"implicit","source":"a","target":"b"}]},"tx":"p:1:createDependencies:3","workspaceRoot":"/"}"#,
        );
        match one_pass(&frame) {
            Some(OnePassFrame::Hook { kind, tx, outcome }) => {
                assert_eq!(kind, "createDependenciesResult");
                assert_eq!(tx, "p:1:createDependencies:3");
                assert_eq!(outcome.dependencies.unwrap().len(), 1);
            }
            _ => panic!("not read in one pass"),
        }
    }

    #[test]
    fn leaves_other_frames_to_the_skim() {
        for frame in [
            &br#"{"payload":{"success":true},"tx":"t","type":"createNodesResult"}"#[..],
            br#"{"type":"loadResult","payload":{"success":true,"name":"p"},"tx":"t"}"#,
            br#"{"type":"emitLog","level":"warn","message":"m"}"#,
        ] {
            assert!(matches!(
                one_pass(&packed(frame)),
                Some(OnePassFrame::Other)
            ));
        }
        let off_type = packed(
            br#"{"type":"createNodesResult","payload":{"success":true,"result":{}},"tx":"t"}"#,
        );
        assert!(deserialize_seed(&off_type, None, OnePass).is_err());
        assert!(skim(&off_type).unwrap().is_some());
    }

    #[test]
    fn skims_type_and_tx() {
        assert_eq!(
            skim(&packed(
                br#"{"type":"loadResult","payload":{"success":true},"tx":"a:1:load:0"}"#
            )),
            Ok(Some(("loadResult".into(), Some("a:1:load:0".into()))))
        );
    }

    #[test]
    fn a_frame_that_is_not_a_message_is_skipped_and_one_that_does_not_parse_is_an_error() {
        assert_eq!(skim(&packed(b"[1,2]")), Ok(None));
        assert_eq!(skim(&packed(br#"{"tx":"a"}"#)), Ok(None));
        assert!(skim(&[message_pack::MESSAGE_PACK_MARKER, 0x82]).is_err());
    }

    #[test]
    fn refuses_a_frame_that_is_not_message_pack() {
        assert!(require_message_pack(&packed(br#"{"a":1}"#)).is_ok());
        assert_eq!(
            require_message_pack(br#"{"a":1}"#).unwrap_err().to_string(),
            "It sent a JSON message; the native plugin client reads only MessagePack."
        );
    }

    #[test]
    fn a_failed_load_carries_the_workers_error() {
        let frame = packed(
            br#"{"type":"loadResult","payload":{"success":false,"error":{"message":"boom"}}}"#,
        );
        match load_result(&frame, None) {
            Err(Failure::Worker(error)) => {
                assert_eq!(
                    error.get("message").and_then(DaemonValue::as_str),
                    Some("boom")
                )
            }
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn offers_create_nodes_only_for_a_pattern() {
        let mut result = PluginWorkerLoadResult {
            create_nodes_pattern: Some(String::new()),
            has_post_tasks_execution: true,
            ..Default::default()
        };
        assert_eq!(offered_hooks(&result), [PluginHook::PostTasksExecution]);
        result.create_nodes_pattern = Some("**/x".into());
        assert_eq!(
            offered_hooks(&result),
            [PluginHook::CreateNodes, PluginHook::PostTasksExecution]
        );
    }
}
