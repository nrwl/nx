//! What the daemon's tasks share: the workspace context, task history, the
//! open client connections and the link to the JS host.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use tokio::sync::{mpsc, watch};

use crate::db::connection::NxDbConnection;
use crate::ipc::value::DaemonValue;
use crate::tasks::task_history::NxTaskHistory;
use crate::watch::types::WatchEvent;
use crate::workspace::context::{ChangeBatch, WorkspaceContext};

use super::ServerOptions;
use super::host::{HostLauncher, HostLink};
use super::host_protocol::{DaemonToHost, Frame, FrameKind};
use super::log;

/// Bytes queued for a client's socket, or the order to close it.
#[derive(Debug)]
pub enum ClientOut {
    Bytes(Vec<u8>),
    Close,
}

struct Client {
    tx: mpsc::UnboundedSender<ClientOut>,
    /// The env this client sent with its first message.
    env: Option<HashMap<String, String>>,
    /// The host generation this client's env and messages have reached.
    host_generation: Option<u64>,
    /// The host generation holding this client's env, which the client
    /// outlives unless its messages went there too.
    env_generation: Option<u64>,
    /// Registered a file watcher or graph listener, which keeps the daemon up.
    listener: bool,
}

const IGNORE_FILE_NAMES: [&str; 2] = [".gitignore", ".nxignore"];

pub struct State {
    pub options: ServerOptions,
    context: WorkspaceContext,
    db: Mutex<Option<Arc<std::sync::Mutex<NxDbConnection>>>>,
    clients: Mutex<HashMap<u32, Client>>,
    next_client: AtomicU32,
    host: Mutex<Option<HostLink>>,
    host_generation: AtomicU64,
    launcher: HostLauncher,
    /// Serializes taking changes from the context with sending them, so the
    /// host applies batches in the order the context produced them.
    forwarding: Mutex<()>,
    last_activity: Mutex<Instant>,
    watcher_error: Mutex<Option<String>>,
    shutdown: watch::Sender<Option<String>>,
    /// Calls made into the JS host, by id, with the host generation that has them.
    calls: Mutex<HashMap<u64, PendingCall>>,
    next_call: AtomicU64,
    /// Whether the daemon builds the graph itself; otherwise the host does.
    pub graph_in_rust: bool,
    /// The replies for the graph revision last served.
    pub(super) served: tokio::sync::Mutex<Option<super::graph::Served>>,
    /// The graph revision the host's own graph readers serve from, which a
    /// new host is sent before anything else.
    latest_revision: Mutex<Option<Frame>>,
    graph_listeners: Mutex<HashSet<u32>>,
    /// The last build without errors, which task hashing reads.
    pub(super) latest_build:
        Mutex<Option<(u32, Arc<crate::project_graph::assemble::built::BuiltGraph>)>>,
    pub(super) hasher: tokio::sync::Mutex<Option<Arc<super::hashing::Hasher>>>,
    pub(super) file_watchers: Mutex<HashMap<u32, super::file_watchers::FileWatcher>>,
    /// Clients waiting on the graph, which hear its progress, and how many of
    /// their requests wait.
    graph_waiters: Mutex<HashMap<u32, usize>>,
    /// Whether the graph cache was written, so a missing one was deleted.
    pub(super) cache_persisted: std::sync::atomic::AtomicBool,
    pub(super) engine_ops:
        Mutex<Option<tokio::sync::mpsc::UnboundedSender<super::graph::EngineOp>>>,
    pub(super) prompts: super::prompts::Prompts,
    /// The client env last applied, and the host generation that has it. Held
    /// while one is applied, so no request runs under half of it.
    applied_env: tokio::sync::Mutex<Option<(u64, HashMap<String, String>)>>,
}

/// `own` with the client's env applied and the reflected keys the client did
/// not send removed, as `applyDaemonEnvFromClient` leaves `process.env`.
fn with_client_env(
    mut own: HashMap<String, String>,
    client_env: Option<HashMap<String, String>>,
) -> HashMap<String, String> {
    if let Some(client_env) = client_env {
        own.retain(|key, _| {
            client_env.contains_key(key)
                || !crate::daemon_environment::is_reflected_daemon_env_var(key.clone())
        });
        own.extend(client_env);
    }
    own
}

struct PendingCall {
    generation: u64,
    reply: tokio::sync::oneshot::Sender<Result<DaemonValue, String>>,
}

impl State {
    pub fn new(
        options: ServerOptions,
        context: WorkspaceContext,
        launcher: HostLauncher,
    ) -> Arc<Self> {
        let graph_in_rust = options.args.graph_in_rust;
        Arc::new(Self {
            options,
            context,
            db: Mutex::new(None),
            clients: Mutex::new(HashMap::new()),
            next_client: AtomicU32::new(1),
            host: Mutex::new(None),
            host_generation: AtomicU64::new(0),
            launcher,
            forwarding: Mutex::new(()),
            last_activity: Mutex::new(Instant::now()),
            watcher_error: Mutex::new(None),
            shutdown: watch::channel(None).0,
            calls: Mutex::new(HashMap::new()),
            next_call: AtomicU64::new(1),
            graph_in_rust,
            served: tokio::sync::Mutex::new(None),
            latest_revision: Mutex::new(None),
            graph_listeners: Mutex::new(HashSet::new()),
            latest_build: Mutex::new(None),
            hasher: tokio::sync::Mutex::new(None),
            file_watchers: Mutex::new(HashMap::new()),
            graph_waiters: Mutex::new(HashMap::new()),
            engine_ops: Mutex::new(None),
            applied_env: tokio::sync::Mutex::new(None),
            cache_persisted: std::sync::atomic::AtomicBool::new(false),
            prompts: Default::default(),
        })
    }

    pub fn context(&self) -> &WorkspaceContext {
        &self.context
    }

    pub fn task_history(&self) -> anyhow::Result<NxTaskHistory> {
        NxTaskHistory::new(&self.db()?)
    }

    /// The workspace database, connected on first use.
    pub fn db(&self) -> anyhow::Result<Arc<std::sync::Mutex<NxDbConnection>>> {
        let mut db = self.db.lock();
        if db.is_none() {
            *db = Some(crate::db::connect_to_nx_db(
                self.options.args.db_directory.clone(),
                None,
            )?);
        }
        Ok(Arc::clone(db.as_ref().expect("connected above")))
    }

    // ----- lifecycle -----

    pub fn touch(&self) {
        *self.last_activity.lock() = Instant::now();
    }

    pub fn idle_for(&self) -> Duration {
        self.last_activity.lock().elapsed()
    }

    pub fn has_listeners(&self) -> bool {
        self.clients.lock().values().any(|client| client.listener)
    }

    pub fn shutdown(&self, reason: impl Into<String>) {
        let reason = reason.into();
        self.shutdown.send_if_modified(|current| {
            if current.is_some() {
                return false;
            }
            *current = Some(reason);
            true
        });
    }

    pub fn shutdown_requested(&self) -> watch::Receiver<Option<String>> {
        self.shutdown.subscribe()
    }

    pub fn watcher_error(&self) -> Option<String> {
        self.watcher_error.lock().clone()
    }

    // ----- clients -----

    pub fn add_client(&self, tx: mpsc::UnboundedSender<ClientOut>) -> u32 {
        let id = self.next_client.fetch_add(1, Ordering::Relaxed);
        self.clients.lock().insert(
            id,
            Client {
                tx,
                env: None,
                host_generation: None,
                env_generation: None,
                listener: false,
            },
        );
        self.touch();
        id
    }

    pub fn wait_for_graph(&self, id: u32) {
        *self.graph_waiters.lock().entry(id).or_insert(0) += 1;
    }

    pub fn stop_waiting_for_graph(&self, id: u32) {
        let mut waiters = self.graph_waiters.lock();
        if let Some(count) = waiters.get_mut(&id) {
            *count -= 1;
            if *count == 0 {
                waiters.remove(&id);
            }
        }
    }

    pub fn graph_waiters(&self) -> Vec<u32> {
        self.graph_waiters.lock().keys().copied().collect()
    }

    pub fn open_connections(&self) -> usize {
        self.clients.lock().len()
    }

    pub fn remove_client(&self, id: u32) {
        self.graph_listeners.lock().remove(&id);
        self.graph_waiters.lock().remove(&id);
        self.file_watchers.lock().remove(&id);
        let removed = self.clients.lock().remove(&id);
        if let Some(generation) =
            removed.and_then(|client| client.host_generation.or(client.env_generation))
        {
            self.send_to_host(generation, Frame::new(FrameKind::ClientEnd, id, Vec::new()));
        }
    }

    pub fn set_client_env(&self, id: u32, env: HashMap<String, String>) {
        let mut clients = self.clients.lock();
        if let Some(client) = clients.get_mut(&id) {
            client.env = Some(env.clone());
            if let Some(generation) = client.host_generation {
                drop(clients);
                if let Ok(frame) = Frame::control(id, &DaemonToHost::ClientEnv { env }) {
                    self.send_to_host(generation, frame);
                }
            }
        }
    }

    /// Applies a client's env before its request runs, for a daemon that
    /// answers without the host: the host works out what the plugin workers
    /// need and whether the graph is stale, as `handleClientEnv` does.
    pub async fn apply_client_env(self: &Arc<Self>, id: u32, env: HashMap<String, String>) {
        if let Some(client) = self.clients.lock().get_mut(&id) {
            client.env = Some(env.clone());
        }
        let mut applied = self.applied_env.lock().await;
        match applied.as_ref() {
            Some((generation, current)) => {
                if *current == env && self.host_generation.load(Ordering::Relaxed) == *generation {
                    return;
                }
            }
            // The host starts with the daemon's own env.
            None => {
                let own: HashMap<_, _> = std::env::vars().collect();
                if with_client_env(own.clone(), Some(env.clone())) == own {
                    return;
                }
            }
        }

        let generation = self.ensure_host();
        if let Some(client) = self.clients.lock().get_mut(&id) {
            client.env_generation = Some(generation);
        }
        if let Ok(frame) = Frame::control(id, &DaemonToHost::ClientEnv { env: env.clone() }) {
            self.send_to_host(generation, frame);
        }
        // Answered after the host queued what the env changes.
        match self
            .call_host("CLIENT_ENV_APPLIED", DaemonValue::Number(id.into()))
            .await
        {
            Ok(_) => *applied = Some((generation, env)),
            Err(e) => log(format!("Could not apply a client's env: {e:#}")),
        }
        super::graph::drain_ops(self).await;
    }

    /// The env the TS daemon runs a client's request under.
    pub(super) fn request_env(&self, id: u32) -> HashMap<String, String> {
        let client_env = self.clients.lock().get(&id).and_then(|c| c.env.clone());
        with_client_env(std::env::vars().collect(), client_env)
    }

    pub fn write_to_client(&self, id: u32, out: ClientOut) {
        if let Some(client) = self.clients.lock().get(&id) {
            let _ = client.tx.send(out);
        }
    }

    // ----- the JS host -----

    /// Sends a client message to the JS host, starting the host if none runs.
    /// Requests that read the graph (`settles_before`) first get the workspace
    /// changes still in flight, as on the TS daemon.
    pub fn forward_to_host(self: &Arc<Self>, id: u32, payload: Vec<u8>, kind: &str) {
        let generation = self.ensure_host();
        // The graph the daemon serves already settled the watch.
        if settles_before(kind) && !self.graph_in_rust {
            self.take_and_forward(|| self.context.settle());
        }

        let env = {
            let mut clients = self.clients.lock();
            let Some(client) = clients.get_mut(&id) else {
                return;
            };
            if matches!(
                kind,
                "REGISTER_FILE_WATCHER" | "REGISTER_PROJECT_GRAPH_LISTENER"
            ) {
                client.listener = true;
            }
            if client.host_generation == Some(generation) {
                None
            } else {
                client.host_generation = Some(generation);
                if client.env_generation == Some(generation) {
                    None
                } else {
                    client.env.clone()
                }
            }
        };
        if let Some(env) = env
            && let Ok(frame) = Frame::control(id, &DaemonToHost::ClientEnv { env })
        {
            self.send_to_host(generation, frame);
        }
        self.send_to_host(generation, Frame::new(FrameKind::ClientData, id, payload));
    }

    fn ensure_host(self: &Arc<Self>) -> u64 {
        let mut host = self.host.lock();
        if let Some(link) = host.as_ref() {
            return link.generation;
        }
        let generation = self.host_generation.fetch_add(1, Ordering::Relaxed) + 1;
        log(format!("Starting the JS host ({generation})"));
        let link = self.launcher.start(Arc::clone(self), generation);
        if let Some(revision) = self.latest_revision.lock().clone() {
            link.send(revision);
        }
        *host = Some(link);
        generation
    }

    /// Sends a graph revision to the host, starting it if none runs, and
    /// keeps it for any host started later.
    pub fn push_to_host(self: &Arc<Self>, revision: Option<Frame>) {
        let Some(revision) = revision else {
            return;
        };
        *self.latest_revision.lock() = Some(revision.clone());
        let generation = self.ensure_host();
        self.send_to_host(generation, revision);
    }

    pub fn add_graph_listener(&self, id: u32) {
        self.graph_listeners.lock().insert(id);
        if let Some(client) = self.clients.lock().get_mut(&id) {
            client.listener = true;
        }
    }

    pub fn graph_listeners(&self) -> Vec<u32> {
        self.graph_listeners.lock().iter().copied().collect()
    }

    fn send_to_host(&self, generation: u64, frame: Frame) {
        if let Some(link) = self.host.lock().as_ref()
            && link.generation == generation
        {
            link.send(frame);
        }
    }

    fn send_control_to_running_host(&self, message: &DaemonToHost) {
        if let Some(link) = self.host.lock().as_ref()
            && let Ok(frame) = Frame::control(0, message)
        {
            link.send(frame);
        }
    }

    /// The host is gone. Every client that reached it loses its connection,
    /// as clients of a TS daemon did when it exited; the next request that
    /// needs JS starts a new host.
    pub fn host_exited(&self, generation: u64, reason: &str) {
        {
            let mut host = self.host.lock();
            match host.as_ref() {
                Some(link) if link.generation == generation => *host = None,
                _ => return,
            }
        }
        log(format!("The JS host ({generation}) stopped: {reason}"));
        self.calls
            .lock()
            .retain(|_, call| call.generation != generation);
        for client in self.clients.lock().values() {
            if client.host_generation == Some(generation) {
                let _ = client.tx.send(ClientOut::Close);
            }
        }
    }

    /// Runs a JS-only function in the host, starting the host if none runs.
    pub async fn call_host(
        self: &Arc<Self>,
        method: &str,
        args: DaemonValue,
    ) -> anyhow::Result<DaemonValue> {
        let generation = self.ensure_host();
        let (id, answer) = self.register_call(generation)?;
        let frame = Frame::control(
            0,
            &DaemonToHost::Call {
                id,
                method: method.to_string(),
                args,
            },
        )?;
        self.send_to_host(generation, frame);
        match answer.await {
            Ok(Ok(value)) => Ok(value),
            Ok(Err(message)) => Err(anyhow::anyhow!(message)),
            // Dropped by `host_exited`.
            Err(_) => Err(anyhow::anyhow!(
                "The JS host stopped before answering {method}"
            )),
        }
    }

    /// Records a call to host `generation`. A host that exited before the
    /// call was recorded has already dropped its calls, so nothing would ever
    /// answer this one.
    pub(super) fn register_call(
        &self,
        generation: u64,
    ) -> anyhow::Result<(
        u64,
        tokio::sync::oneshot::Receiver<Result<DaemonValue, String>>,
    )> {
        let id = self.next_call.fetch_add(1, Ordering::Relaxed);
        let (reply, answer) = tokio::sync::oneshot::channel();
        self.calls
            .lock()
            .insert(id, PendingCall { generation, reply });
        let live = self.host.lock().as_ref().map(|link| link.generation) == Some(generation);
        if !live {
            self.calls.lock().remove(&id);
            anyhow::bail!("The JS host stopped before it was called");
        }
        Ok((id, answer))
    }

    #[cfg(test)]
    pub(super) fn pending_calls(&self) -> usize {
        self.calls.lock().len()
    }

    /// Settles a call the host answered.
    pub fn complete_call(&self, id: u64, result: Result<DaemonValue, String>) {
        if let Some(call) = self.calls.lock().remove(&id) {
            let _ = call.reply.send(result);
        }
    }

    /// Tells the host to shut down and hands back its link, so the caller can
    /// wait for it to clean up and exit.
    pub fn stop_host(&self, reason: &str) -> Option<HostLink> {
        self.send_control_to_running_host(&DaemonToHost::Shutdown {
            reason: reason.to_string(),
        });
        self.host.lock().take()
    }

    // ----- workspace changes -----

    /// Hands a batch the context applied to the JS host. An edit to an
    /// ignore file stops the daemon, because the watch's ignore rules are
    /// fixed when it starts.
    pub fn forward_changes(&self, batch: ChangeBatch) {
        if batch.is_empty() {
            return;
        }
        self.touch();
        let changed_ignore_file = batch
            .created_files
            .iter()
            .chain(&batch.updated_files)
            .map(|file| file.file.as_str())
            .chain(batch.deleted_files.iter().map(String::as_str))
            .any(|path| IGNORE_FILE_NAMES.contains(&path.rsplit('/').next().unwrap_or(path)));
        if changed_ignore_file {
            self.shutdown("Stopping the daemon the set of ignored files changed (native)");
            return;
        }
        if self.graph_in_rust {
            super::file_watchers::notify(self, &batch);
        }
        self.send_control_to_running_host(&DaemonToHost::WorkspaceChanges {
            batch: batch.into(),
        });
    }

    /// Takes the changes the watch delivered and sends them on, in order.
    pub fn take_and_forward(&self, take: impl FnOnce() -> ChangeBatch) {
        let _order = self.forwarding.lock();
        self.forward_changes(take());
    }

    pub fn forward_watch_events(&self, events: Vec<WatchEvent>) {
        self.send_control_to_running_host(&DaemonToHost::WatchEvents { events });
    }

    pub fn record_watcher_error(&self, message: String) {
        log(format!("Unexpected workspace watcher error: {message}"));
        *self.watcher_error.lock() = Some(message.clone());
        super::file_watchers::notify_error(self, &message);
        self.send_control_to_running_host(&DaemonToHost::WatcherError { message });
    }
}

/// Whether a forwarded request waits for writes still in flight from the
/// kernel. Only the requests that read the graph do, as on the TS daemon;
/// the wait costs every other request its full grace.
pub(super) fn settles_before(kind: &str) -> bool {
    matches!(
        kind,
        "REQUEST_PROJECT_GRAPH"
            | "HASH_TASKS"
            | "HASH_TASKS_SETTLED"
            | "HASH_TASKS_UPFRONT"
            | "SELECT_AFFECTED_TASKS"
            | "GET_SYNC_GENERATOR_CHANGES"
            | "CLEAR_CACHED_SYNC_GENERATOR_CHANGES"
            | "GET_REGISTERED_SYNC_GENERATORS"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env(pairs: &[(&str, &str)]) -> HashMap<String, String> {
        pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect()
    }

    #[test]
    fn a_request_runs_under_the_clients_env() {
        let own = env(&[
            ("NX_SKIP_VSCODE_EXTENSION_INSTALL", "true"),
            ("TERM_PROGRAM", "vscode"),
        ]);
        let client = env(&[("TERM_PROGRAM", "cursor"), ("CODESPACES", "true")]);
        assert_eq!(
            with_client_env(own.clone(), Some(client.clone())),
            client,
            "the client's values win, and reflected keys it did not send are dropped"
        );
        assert_eq!(with_client_env(own.clone(), None), own);
    }
}
