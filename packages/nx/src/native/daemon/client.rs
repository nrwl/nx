//! A client for the Nx daemon with the behavior of `daemon/client/ts-client.ts`:
//! one request in flight at a time, the daemon started when none answers, a
//! dropped connection reconnected and its request replayed, and file watcher
//! and project graph listener subscriptions.

use futures::FutureExt;
use interprocess::local_socket::tokio::{RecvHalf, SendHalf, prelude::*};
use serde::Deserialize;
use serde::de::{DeserializeOwned, IgnoredAny};
use serde_json::Value;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, BufReader};

use super::discovery;
use super::error::{ConnectFailure, DaemonClientError, Result};
use super::launcher::DaemonLauncher;
use super::messages::{DaemonEnvelope, DaemonMessage, DaemonPush, DaemonRequest, EmitLogLevel};
use super::subscription::{SubscriptionKind, Subscriptions};
use super::tap::{Tap, TapSeed};
use crate::native::ipc::framing::{
    Format, describe_tail, deserialize, deserialize_seed, format_of, is_map, read_frame,
    write_frame,
};
use crate::native::ipc::message_pack;

pub type LogHandler = Arc<dyn Fn(EmitLogLevel, String) + Send + Sync>;
pub type ConnectedHandler = Arc<dyn Fn(Option<u32>) + Send + Sync>;
pub type ProgressHandler = Box<dyn FnMut(String) + Send>;

/// What the client needs to know about its workspace.
pub struct DaemonClientOptions {
    pub workspace_root: String,
    /// `<workspace data>/d`, which holds `server-process.json`.
    pub daemon_dir: PathBuf,
    pub nx_version: String,
    /// A plugin worker never starts a daemon or reflects its environment, and
    /// a lost connection is final for it.
    pub is_plugin_worker: bool,
    /// Whether this client runs under `NX_NATIVE_EXPERIMENT`; a daemon started
    /// in the other mode is refused.
    pub native_experiment: bool,
    /// `NX_MAX_MESSAGE_SIZE`, read where the options are built: frames are
    /// read and decoded off the JS thread, where reading the environment is
    /// unsafe.
    pub max_message_size: Option<u64>,
    /// `NX_USE_BINARY_SERIALIZER`: write requests as MessagePack, so the daemon
    /// answers in it too. Subscription registrations stay JSON.
    pub binary: bool,
    /// How to start a daemon. Without one, the client only connects.
    pub launcher: Option<DaemonLauncher>,
}

/// Callbacks into the embedding process.
#[derive(Default)]
pub struct DaemonClientHooks {
    /// The environment a started daemon gets. Without it the daemon inherits
    /// this process's environment.
    pub spawn_env: Option<HashMap<String, String>>,
    /// The environment reflected into the daemon on this client's first message.
    pub client_env: Option<HashMap<String, String>>,
    pub on_log: Option<LogHandler>,
    pub on_connected: Option<ConnectedHandler>,
}

pub const SERVER_POLL_INTERVAL: Duration = Duration::from_millis(10);
pub const SERVER_POLL_ATTEMPTS: u32 = 6000;
const RESPONSE_TIMEOUT: Duration = Duration::from_secs(20 * 60);
const SOCKET_REFUSED_EXIT_CODE: i32 = 78;

pub(crate) struct Connection {
    reader: BufReader<RecvHalf>,
    writer: SendHalf,
    socket_path: PathBuf,
}

impl Connection {
    pub(crate) async fn open(socket_path: &Path) -> Result<Self> {
        let (reader, writer) = discovery::dial(socket_path).await?.split();
        Ok(Self {
            reader: BufReader::new(reader),
            writer,
            socket_path: socket_path.to_path_buf(),
        })
    }

    /// Whether the daemon closed this idle connection, or left bytes on it
    /// that no request asked for. Either way it cannot carry a request.
    fn is_stale(&mut self) -> bool {
        self.reader.fill_buf().now_or_never().is_some()
    }

    pub(crate) fn into_halves(self) -> (BufReader<RecvHalf>, SendHalf) {
        (self.reader, self.writer)
    }

    pub(crate) async fn write(&mut self, payload: &[u8]) -> Result<()> {
        write_frame(&mut self.writer, payload)
            .await
            .map_err(|e| self.on_io(e.into()))
    }

    /// `Ok(None)` is the daemon closing the connection between frames.
    pub(crate) async fn read(&mut self, max_message_size: Option<u64>) -> Result<Option<Vec<u8>>> {
        read_frame(&mut self.reader, max_message_size)
            .await
            .map_err(|e| self.on_io(e.into()))
    }

    /// A reset reads as the TS client's `read ECONNRESET`; EOF mid-frame
    /// stays a closed connection.
    fn on_io(&self, error: DaemonClientError) -> DaemonClientError {
        match error {
            DaemonClientError::Io(e) if matches!(ConnectFailure::of(&e), ConnectFailure::Reset) => {
                DaemonClientError::from_io_on(&self.socket_path, e)
            }
            other => other,
        }
    }
}

#[derive(Default)]
pub(crate) struct RequestState {
    connection: Option<Connection>,
    env_reflected: bool,
    /// A plugin worker's connection is gone for good, until `reset`.
    plugin_connection_lost: bool,
}

impl Inner {
    /// The message with this client's workspace root, and `env` when given.
    pub(crate) fn stamp(
        &self,
        message: &[u8],
        env: Option<HashMap<String, String>>,
    ) -> Result<Vec<u8>> {
        let envelope = DaemonEnvelope {
            workspace_root: Some(self.options.workspace_root.clone()),
            env,
        };
        with_envelope(message, &envelope)
    }
}

pub(crate) struct Inner {
    pub(crate) options: DaemonClientOptions,
    pub(crate) hooks: DaemonClientHooks,
    pub(crate) server_poll_attempts: u32,
    pub(crate) registration_timeout: Duration,
    state: tokio::sync::Mutex<RequestState>,
    pub(crate) file_watchers: Subscriptions,
    pub(crate) graph_listeners: Subscriptions,
}

#[derive(Clone)]
pub struct DaemonClient {
    pub(crate) inner: Arc<Inner>,
}

impl DaemonClient {
    pub fn new(options: DaemonClientOptions, hooks: DaemonClientHooks) -> Self {
        Self {
            inner: Arc::new(Inner {
                options,
                hooks,
                server_poll_attempts: SERVER_POLL_ATTEMPTS,
                registration_timeout: super::subscription::REGISTRATION_TIMEOUT,
                state: tokio::sync::Mutex::new(RequestState::default()),
                file_watchers: Subscriptions::new(SubscriptionKind::FileWatcher),
                graph_listeners: Subscriptions::new(SubscriptionKind::ProjectGraphListener),
            }),
        }
    }

    /// Sends a typed request and parses its response. Each frame is parsed
    /// once, its `type` and `error` read on the way.
    pub async fn request<T: DeserializeOwned>(
        &self,
        request: DaemonRequest,
        on_progress: Option<ProgressHandler>,
    ) -> Result<T> {
        let max = self.inner.options.max_message_size;
        self.round_trip(request, on_progress, |frame| typed_frame::<T>(frame, max))
            .await
    }

    /// Sends a request and returns its response as the daemon wrote it, JSON
    /// or MessagePack, for a caller that decodes it itself.
    pub async fn request_raw(
        &self,
        request: DaemonRequest,
        on_progress: Option<ProgressHandler>,
    ) -> Result<Vec<u8>> {
        let max = self.inner.options.max_message_size;
        self.round_trip(request, on_progress, |frame| raw_frame(frame, max))
            .await
    }

    /// The response to `request`, which is not an error. A request is written
    /// as JSON unless the client prefers binary or the request holds a BigInt,
    /// which JSON cannot carry; then it is MessagePack.
    async fn round_trip<R>(
        &self,
        request: DaemonRequest,
        on_progress: Option<ProgressHandler>,
        classify: impl FnMut(Vec<u8>) -> Result<Frame<R>>,
    ) -> Result<R> {
        let message_type = <&str>::from(&request);
        let message = DaemonMessage {
            request,
            envelope: DaemonEnvelope::default(),
        };
        let json = if self.inner.options.binary {
            None
        } else {
            serde_json::to_vec(&message).ok()
        };
        let body = match json {
            Some(body) => body,
            None => message_pack::encode(&message)
                .map_err(|e| DaemonClientError::Callback(e.to_string()))?,
        };
        self.send(message_type, body, on_progress, classify).await
    }

    /// Sends a JSON or MessagePack message without its envelope and returns
    /// the response `classify` makes of the frame that is not a push. The
    /// workspace root, and on the first message the client environment, are
    /// added here.
    pub(crate) async fn send<R>(
        &self,
        message_type: &str,
        message: Vec<u8>,
        mut on_progress: Option<ProgressHandler>,
        mut classify: impl FnMut(Vec<u8>) -> Result<Frame<R>>,
    ) -> Result<R> {
        let mut state = self.inner.state.lock().await;
        if state.plugin_connection_lost {
            return Err(DaemonClientError::PluginConnectionLost);
        }

        let mut env = None;
        if !state.env_reflected && !self.inner.options.is_plugin_worker {
            env = self.inner.hooks.client_env.clone();
            state.env_reflected = true;
        }
        let payload = self.inner.stamp(&message, env)?;

        self.ensure_connected(&mut state).await?;
        let mut redialed = false;
        loop {
            let connection = state
                .connection
                .as_mut()
                .expect("connected before the round trip");
            // A write that fails never reached the daemon, so it is safe to
            // send once more on a fresh connection.
            if let Err(error) = connection.write(&payload).await {
                state.connection = None;
                if redialed {
                    return Err(error);
                }
                redialed = true;
                self.ensure_connected(&mut state).await?;
                continue;
            }
            let connection = state.connection.as_mut().expect("written above");
            let result = tokio::time::timeout(
                RESPONSE_TIMEOUT,
                self.read_response(connection, &mut on_progress, &mut classify),
            )
            .await
            .unwrap_or_else(|_| Err(DaemonClientError::Timeout(message_type.to_string())));

            match result {
                Ok(response) => return Ok(response),
                Err(error) if error.is_connection_loss() => {
                    state.connection = None;
                    self.reconnect(&mut state).await?;
                }
                Err(error) => {
                    if error.breaks_connection() {
                        state.connection = None;
                    }
                    return Err(error);
                }
            }
        }
    }

    async fn read_response<R>(
        &self,
        connection: &mut Connection,
        on_progress: &mut Option<ProgressHandler>,
        classify: &mut impl FnMut(Vec<u8>) -> Result<Frame<R>>,
    ) -> Result<R> {
        loop {
            let frame = connection
                .read(self.inner.options.max_message_size)
                .await?
                .ok_or(DaemonClientError::ConnectionClosed)?;
            match classify(frame)? {
                Frame::Response(response) => return Ok(response),
                Frame::Push(DaemonPush::UpdateProgressMessage { message }) => {
                    if let Some(handler) = on_progress.as_mut() {
                        handler(message);
                    }
                }
                Frame::Push(DaemonPush::EmitLog { level, message }) => {
                    if let Some(handler) = &self.inner.hooks.on_log {
                        handler(level, message);
                    }
                }
                Frame::Push(_) => {}
            }
        }
    }

    /// `handleConnectionError`: a plugin worker's loss is final. A daemon whose
    /// process file is gone has shut down and is replaced, as the TS client
    /// does after resetting on an idle close; one still recorded is waited
    /// for.
    async fn reconnect(&self, state: &mut RequestState) -> Result<()> {
        if self.inner.options.is_plugin_worker {
            state.plugin_connection_lost = true;
            return Err(DaemonClientError::PluginConnectionLost);
        }
        if matches!(self.socket_path(), Err(DaemonClientError::NotRunning)) {
            return self.ensure_connected(state).await;
        }
        match self.wait_for_server(None).await? {
            Poll::Connected(connection) => {
                state.connection = Some(connection);
                Ok(())
            }
            Poll::Unavailable { .. } => Err(DaemonClientError::ConnectionClosed),
        }
    }

    /// Holds the request queue, as the TS client's subscriptions do while
    /// they connect.
    pub(crate) async fn queue(&self) -> tokio::sync::MutexGuard<'_, RequestState> {
        self.inner.state.lock().await
    }

    /// `startDaemonIfNecessary`.
    async fn ensure_connected(&self, state: &mut RequestState) -> Result<()> {
        // A daemon that exits while this client is idle leaves the socket
        // closed; the TS client resets on that close and starts over.
        if state.connection.as_mut().is_some_and(Connection::is_stale) {
            state.connection = None;
        }
        if state.connection.is_some() {
            return Ok(());
        }
        state.connection = Some(self.connect_or_start().await?);
        Ok(())
    }

    /// Connects to the recorded daemon, starting one when there is none, and
    /// tells `on_connected` which daemon answered.
    pub(crate) async fn connect_or_start(&self) -> Result<Connection> {
        let (connection, started) = self.connect_or_start_daemon().await?;
        if let Some(handler) = &self.inner.hooks.on_connected {
            handler(started.or_else(|| discovery::process_id(&self.inner.options.daemon_dir)));
        }
        Ok(connection)
    }

    async fn connect_or_start_daemon(&self) -> Result<(Connection, Option<u32>)> {
        let probe_refusal = match self.socket_path() {
            Ok(path) => match Connection::open(&path).await {
                Ok(connection) => return Ok((connection, None)),
                Err(error @ DaemonClientError::Connect { .. }) => Some(error),
                Err(error) => return Err(error),
            },
            Err(error) if error.is_mismatch() || matches!(error, DaemonClientError::NotRunning) => {
                None
            }
            Err(error) => return Err(error),
        };
        let (connection, pid) = self.start_daemon(probe_refusal).await?;
        Ok((connection, Some(pid)))
    }

    fn socket_path(&self) -> Result<PathBuf> {
        discovery::socket_path(
            &self.inner.options.daemon_dir,
            &self.inner.options.nx_version,
            self.inner.options.native_experiment,
        )
    }

    /// Whether a daemon on this version and mode answers. A daemon on another
    /// version or mode is an error, as in `isServerAvailable`.
    pub async fn is_server_available(&self) -> Result<bool> {
        match self.socket_path() {
            Ok(path) => Ok(Connection::open(&path).await.is_ok()),
            Err(error) if error.is_mismatch() => Err(error),
            Err(_) => Ok(false),
        }
    }

    /// Starts a daemon and waits for it to answer, as `nx daemon --start` does.
    pub async fn start_in_background(&self) -> Result<u32> {
        let (_, pid) = self.start_daemon(None).await?;
        Ok(pid)
    }

    async fn start_daemon(
        &self,
        probe_refusal: Option<DaemonClientError>,
    ) -> Result<(Connection, u32)> {
        if self.inner.options.is_plugin_worker {
            return Err(DaemonClientError::PluginWorkerCannotStart);
        }
        let Some(launcher) = &self.inner.options.launcher else {
            return Err(DaemonClientError::StartFailed {
                refused_bind: false,
            });
        };
        let mut child = launcher.spawn(
            self.inner.hooks.spawn_env.as_ref(),
            &self.inner.options.daemon_dir,
        )?;
        let pid = child.id();

        let poll = self.wait_for_server(Some(&mut child)).await?;
        let refused_bind = matches!(
            child.try_wait(),
            Ok(Some(status)) if status.code() == Some(SOCKET_REFUSED_EXIT_CODE)
        );
        // Reaps the daemon whenever it exits, as Node does for the TS client's.
        std::thread::spawn(move || {
            let _ = child.wait();
        });
        match poll {
            Poll::Connected(connection) => Ok((connection, pid)),
            // A permission refusal, the poll's before the probe's, explains
            // the failure better than a generic one.
            Poll::Unavailable { refusal } => Err([refusal, probe_refusal]
                .into_iter()
                .flatten()
                .find(is_permission_denied)
                .unwrap_or(DaemonClientError::StartFailed { refused_bind })),
        }
    }

    /// `waitForServerToBeAvailable`: polls for 60s, stopping early on a
    /// permission refusal, which retrying cannot change. Given the daemon this
    /// client just `started`, it reaps it as it goes and keeps polling past a
    /// record from another version or mode, which that daemon will replace.
    pub(crate) async fn wait_for_server(
        &self,
        mut started: Option<&mut std::process::Child>,
    ) -> Result<Poll> {
        let ignore_version_mismatch = started.is_some();
        let mut refusal = None;
        for _ in 0..self.inner.server_poll_attempts {
            tokio::time::sleep(SERVER_POLL_INTERVAL).await;
            if let Some(child) = started.as_deref_mut() {
                let _ = child.try_wait();
            }
            let path = match self.socket_path() {
                Ok(path) => path,
                Err(error) if error.is_mismatch() && !ignore_version_mismatch => {
                    return Err(error);
                }
                Err(_) => continue,
            };
            match Connection::open(&path).await {
                Ok(connection) => return Ok(Poll::Connected(connection)),
                Err(error) => {
                    let stop = is_permission_denied(&error);
                    refusal = Some(error);
                    if stop {
                        break;
                    }
                }
            }
        }
        Ok(Poll::Unavailable { refusal })
    }

    /// Stops the recorded daemon and removes its socket directory.
    pub fn stop(&self) -> Result<()> {
        let killed = match signalable_pid(discovery::process_id(&self.inner.options.daemon_dir)) {
            Some(pid) => terminate(pid),
            None => Ok(()),
        };
        remove_socket_dir(&self.inner.options.workspace_root);
        killed
    }

    /// Drops every connection and subscription and forgets a plugin worker's
    /// lost connection.
    pub async fn reset(&self) {
        self.inner.file_watchers.close_all();
        self.inner.graph_listeners.close_all();
        let mut state = self.inner.state.lock().await;
        state.connection = None;
        state.plugin_connection_lost = false;
    }
}

pub(crate) enum Poll {
    Connected(Connection),
    Unavailable { refusal: Option<DaemonClientError> },
}

/// A response's `type` and `error`, whatever their values: a reply a
/// background module builds may carry any JSON under either.
#[derive(Deserialize)]
struct Probe {
    #[serde(rename = "type")]
    kind: Option<Value>,
    error: Option<IgnoredAny>,
}

/// Where the first non-whitespace byte is.
fn first_byte(bytes: &[u8]) -> Option<usize> {
    bytes.iter().position(|b| !b.is_ascii_whitespace())
}

/// A frame read while a request waits: a push the daemon streams, or the
/// response.
pub(crate) enum Frame<R> {
    Push(DaemonPush),
    Response(R),
}

fn is_streamed_push(kind: &str) -> bool {
    matches!(kind, "UPDATE_PROGRESS_MESSAGE" | "EMIT_LOG")
}

/// Classifies a frame for a caller that takes its bytes. A skim reads only
/// the top-level `type` and `error`, so a JS caller's project graph is built
/// once, on the JS thread.
fn raw_frame(frame: Vec<u8>, max: Option<u64>) -> Result<Frame<Vec<u8>>> {
    let Probed { push, error } = probe(&frame, max)?;
    if let Some(push) = push {
        return Ok(Frame::Push(push));
    }
    if error && let Some(error) = response_error(&frame, max)? {
        return Err(DaemonClientError::Daemon(error));
    }
    Ok(Frame::Response(frame))
}

/// Classifies a frame while parsing it as `T`. A frame `T` cannot read may
/// still be a push or an error, so the skim decides those.
fn typed_frame<T: DeserializeOwned>(frame: Vec<u8>, max: Option<u64>) -> Result<Frame<T>> {
    let mut tap = Tap::default();
    match deserialize_seed(&frame, max, TapSeed::<T>::new(&mut tap)) {
        Ok(response) => {
            if tap
                .kind
                .as_ref()
                .and_then(Value::as_str)
                .is_some_and(is_streamed_push)
            {
                return Ok(Frame::Push(deserialize(&frame, max)?));
            }
            match tap.error {
                Some(error) if is_truthy(&error) => {
                    Err(DaemonClientError::Daemon(error.to_string()))
                }
                _ => Ok(Frame::Response(response)),
            }
        }
        Err(error) => match raw_frame(frame, max)? {
            Frame::Push(push) => Ok(Frame::Push(push)),
            Frame::Response(_) => Err(error.into()),
        },
    }
}

/// What a skim of a frame finds: whether it is a push the daemon streams, and
/// whether it carries an `error`. A v8 frame is never a push, since pushes
/// follow the format the client writes.
struct Probed {
    push: Option<DaemonPush>,
    error: bool,
}

fn probe(frame: &[u8], max: Option<u64>) -> Result<Probed> {
    let (kind, error) = match format_of(frame) {
        Format::Json if is_map(frame) => {
            let probe = deserialize::<Probe>(frame, max)?;
            (
                probe.kind.and_then(|kind| kind.as_str().map(str::to_owned)),
                probe.error.is_some(),
            )
        }
        Format::MessagePack => {
            let [kind, error] = message_pack::top_level_fields(frame, ["type", "error"])
                .map_err(|e| message_pack_error(frame, e))?;
            (
                match kind {
                    message_pack::Field::String(kind) => Some(kind),
                    _ => None,
                },
                !matches!(
                    error,
                    message_pack::Field::Missing | message_pack::Field::Falsy
                ),
            )
        }
        _ => (None, false),
    };
    let push = match kind.as_deref() {
        Some(kind) if is_streamed_push(kind) => Some(deserialize(frame, max)?),
        _ => None,
    };
    Ok(Probed { push, error })
}

/// The `error` a response carries, as the TS client reads it.
fn response_error(response: &[u8], max: Option<u64>) -> Result<Option<String>> {
    let value: Value = deserialize(response, max)?;
    Ok(is_truthy(&value["error"]).then(|| value["error"].to_string()))
}

fn message_pack_error(frame: &[u8], error: std::io::Error) -> DaemonClientError {
    DaemonClientError::Deserialize {
        message: error.to_string(),
        tail: describe_tail(frame),
    }
}

/// The TS client rejects on `if (parsedResult.error)`.
pub(crate) fn is_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|n| n != 0.0),
        Value::String(s) => !s.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

fn is_permission_denied(error: &DaemonClientError) -> bool {
    matches!(
        error,
        DaemonClientError::Connect {
            failure: ConnectFailure::PermissionDenied,
            ..
        }
    )
}

/// Puts the envelope's fields at the front of a JSON object, or into a
/// MessagePack map.
pub(crate) fn with_envelope(message: &[u8], envelope: &DaemonEnvelope) -> Result<Vec<u8>> {
    match format_of(message) {
        Format::Json => with_json_envelope(message, envelope),
        Format::MessagePack => with_message_pack_envelope(message, envelope),
        Format::V8 => Err(DaemonClientError::Callback(
            "The native daemon client cannot send a v8-serialized message".into(),
        )),
    }
}

fn with_json_envelope(message: &[u8], envelope: &DaemonEnvelope) -> Result<Vec<u8>> {
    let start = first_byte(message)
        .filter(|&i| message[i] == b'{')
        .ok_or_else(|| {
            DaemonClientError::Callback("A daemon message must be a JSON object".into())
        })?;
    let body = &message[start + 1..];
    let envelope = serde_json::to_vec(envelope)?;
    let fields = &envelope[1..envelope.len() - 1];

    let mut out = Vec::with_capacity(message.len() + envelope.len());
    out.push(b'{');
    out.extend_from_slice(fields);
    let body_is_empty = first_byte(body).is_some_and(|i| body[i] == b'}');
    if !fields.is_empty() && !body_is_empty {
        out.push(b',');
    }
    out.extend_from_slice(body);
    Ok(out)
}

/// Appends the envelope's fields to a MessagePack map, so the daemon's last-wins
/// read lets them override the message's. Appending keeps every string
/// reference in the message pointing at the same literal, and leaves the
/// message's values, BigInts included, as the sender wrote them.
fn with_message_pack_envelope(message: &[u8], envelope: &DaemonEnvelope) -> Result<Vec<u8>> {
    let not_a_map =
        || DaemonClientError::Callback("A daemon message must be a MessagePack map".into());
    let (count, header_len) = match message.get(1..) {
        Some([b @ 0x80..=0x8f, ..]) => (usize::from(b & 0x0f), 1),
        Some([0xde, a, b, ..]) => (usize::from(u16::from_be_bytes([*a, *b])), 3),
        Some([0xdf, a, b, c, d, ..]) => (u32::from_be_bytes([*a, *b, *c, *d]) as usize, 5),
        _ => return Err(not_a_map()),
    };

    let (fields, added) =
        envelope_fields(envelope).map_err(|e| DaemonClientError::Callback(e.to_string()))?;

    let mut out = Vec::with_capacity(message.len() + 64);
    out.push(message_pack::MESSAGE_PACK_MARKER);
    let total = u32::try_from(count + added).map_err(|_| not_a_map())?;
    match total {
        0..=15 => out.push(0x80 | total as u8),
        16..=0xffff => {
            out.push(0xde);
            out.extend_from_slice(&(total as u16).to_be_bytes());
        }
        _ => {
            out.push(0xdf);
            out.extend_from_slice(&total.to_be_bytes());
        }
    }
    out.extend_from_slice(&message[1 + header_len..]);
    out.extend_from_slice(&fields);
    Ok(out)
}

/// The envelope's set fields as MessagePack key-value pairs, and how many.
fn envelope_fields(
    envelope: &DaemonEnvelope,
) -> std::result::Result<(Vec<u8>, usize), message_pack::Error> {
    let mut fields = Vec::new();
    let mut added = 0;
    if let Some(root) = &envelope.workspace_root {
        message_pack::write(&mut fields, "workspaceRoot")?;
        message_pack::write(&mut fields, root)?;
        added += 1;
    }
    if let Some(env) = &envelope.env {
        message_pack::write(&mut fields, "env")?;
        message_pack::write(&mut fields, env)?;
        added += 1;
    }
    Ok((fields, added))
}

/// A recorded pid that is safe to signal. 0 or one past `i32::MAX` would
/// signal a whole process group or every process the user owns; the TS
/// client skips a falsy pid.
fn signalable_pid(recorded: Option<u32>) -> Option<i32> {
    recorded
        .and_then(|pid| i32::try_from(pid).ok())
        .filter(|pid| *pid > 0)
}

#[cfg(unix)]
fn terminate(pid: i32) -> Result<()> {
    use nix::errno::Errno;
    use nix::sys::signal::{Signal, kill};
    use nix::unistd::Pid;

    match kill(Pid::from_raw(pid), Signal::SIGTERM) {
        Ok(()) | Err(Errno::ESRCH) => Ok(()),
        Err(errno) => Err(std::io::Error::from(errno).into()),
    }
}

#[cfg(windows)]
fn terminate(pid: i32) -> Result<()> {
    use winapi::um::handleapi::CloseHandle;
    use winapi::um::processthreadsapi::{OpenProcess, TerminateProcess};
    use winapi::um::winnt::PROCESS_TERMINATE;

    unsafe {
        let handle = OpenProcess(PROCESS_TERMINATE, 0, pid as u32);
        if handle.is_null() {
            return Ok(());
        }
        let terminated = TerminateProcess(handle, 1);
        CloseHandle(handle);
        if terminated == 0 {
            return Err(std::io::Error::last_os_error().into());
        }
    }
    Ok(())
}

fn remove_socket_dir(workspace_root: &str) {
    use crate::native::utils::socket_path::{SocketKind, resolve_socket_path};

    if let Ok(resolution) = resolve_socket_path(SocketKind::Daemon, workspace_root, None) {
        let _ = std::fs::remove_dir_all(resolution.dir);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::native::ipc::value::DaemonValue;

    #[test]
    fn signalable_pid_refuses_pids_that_reach_more_than_one_process() {
        assert_eq!(signalable_pid(Some(1234)), Some(1234));
        for pid in [None, Some(0), Some(u32::MAX), Some(i32::MAX as u32 + 1)] {
            assert_eq!(signalable_pid(pid), None, "{pid:?}");
        }
    }

    fn message_pack(value: serde_json::Value) -> Vec<u8> {
        message_pack::encode(&serde_json::from_value::<DaemonValue>(value).unwrap()).unwrap()
    }

    #[test]
    fn with_envelope_inserts_the_envelope_into_a_message_pack_map() {
        let envelope = DaemonEnvelope {
            workspace_root: Some("/repo".into()),
            env: Some([("PATH".to_string(), "/bin".to_string())].into()),
        };
        let out = with_envelope(
            &message_pack(serde_json::json!({ "type": "GLOB", "globs": [] })),
            &envelope,
        )
        .unwrap();

        let value: Value = deserialize(&out, None).unwrap();
        assert_eq!(
            value,
            serde_json::json!({ "workspaceRoot": "/repo", "env": { "PATH": "/bin" }, "type": "GLOB", "globs": [] })
        );
        assert!(with_envelope(&[0xff, 0x0f], &envelope).is_err());
    }

    #[test]
    fn with_envelope_appends_and_leaves_references_and_bigints_as_written() {
        // {"type": "GLOB", "glob": ref 1, "size": 7n}
        let mut message = vec![
            message_pack::MESSAGE_PACK_MARKER,
            0x83,
            0xa4,
            b't',
            b'y',
            b'p',
            b'e',
            0xa4,
            b'G',
            b'L',
            b'O',
            b'B',
            0xa4,
            b'g',
            b'l',
            b'o',
            b'b',
            0xd4,
            0x02,
            0x01,
            0xa4,
            b's',
            b'i',
            b'z',
            b'e',
        ];
        let bigint = [0xc7, 9, 0x01, 0, 7, 0, 0, 0, 0, 0, 0, 0];
        message.extend_from_slice(&bigint);
        let env: std::collections::HashMap<String, String> = (0..20)
            .map(|i| (format!("VAR_{i}"), "v".to_string()))
            .collect();
        let envelope = DaemonEnvelope {
            workspace_root: Some("/repo".into()),
            env: Some(env.into_iter().collect()),
        };

        let out = with_envelope(&message, &envelope).unwrap();

        assert_eq!(
            out[1], 0x85,
            "three message fields plus two envelope fields"
        );
        assert!(
            out.windows(bigint.len()).any(|w| w == bigint),
            "BigInt rewritten"
        );
        let value: DaemonValue = deserialize(&out, None).unwrap();
        assert_eq!(
            value.get("glob").and_then(DaemonValue::as_str),
            Some("GLOB")
        );
        assert_eq!(
            value.get("size"),
            Some(&DaemonValue::BigInt {
                negative: false,
                words: vec![7]
            })
        );
        assert_eq!(
            value.get("workspaceRoot").and_then(DaemonValue::as_str),
            Some("/repo")
        );
        assert_eq!(
            value
                .get("env")
                .and_then(DaemonValue::as_object)
                .unwrap()
                .len(),
            20
        );
    }

    #[test]
    fn with_envelope_grows_the_map_header_past_fifteen_entries() {
        let entries: serde_json::Map<String, serde_json::Value> = (0..15)
            .map(|i| (format!("k{i}"), serde_json::json!(i)))
            .collect();
        let message = message_pack(serde_json::Value::Object(entries));
        let envelope = DaemonEnvelope {
            workspace_root: Some("/repo".into()),
            env: None,
        };

        let out = with_envelope(&message, &envelope).unwrap();

        assert_eq!(&out[1..4], &[0xde, 0x00, 0x10]);
        let value: Value = deserialize(&out, None).unwrap();
        assert_eq!(value.as_object().unwrap().len(), 16);
    }

    fn probe_push(frame: &[u8]) -> Result<Option<DaemonPush>> {
        probe(frame, None).map(|probed| probed.push)
    }

    /// As `request` checks a response: probe, then decode only a flagged one.
    fn checked_error(response: &[u8]) -> Result<Option<String>> {
        if probe(response, None)?.error {
            response_error(response, None)
        } else {
            Ok(None)
        }
    }

    #[test]
    fn a_typed_read_finds_pushes_and_errors_in_the_same_pass() {
        #[derive(serde::Deserialize, Debug)]
        struct Loose {
            #[allow(dead_code)]
            message: Option<String>,
        }
        for frame in [
            br#"{"type":"EMIT_LOG","level":"warn","message":"x"}"#.to_vec(),
            message_pack(
                serde_json::json!({ "type": "EMIT_LOG", "level": "warn", "message": "x" }),
            ),
        ] {
            // `Loose` reads the push as a response, so only the tap tells.
            assert!(matches!(
                typed_frame::<Loose>(frame, None).unwrap(),
                Frame::Push(DaemonPush::EmitLog { .. })
            ));
        }
        for frame in [
            br#"{"message":"m","error":{"message":"boom"}}"#.to_vec(),
            message_pack(serde_json::json!({ "message": "m", "error": "boom" })),
        ] {
            let Err(DaemonClientError::Daemon(error)) = typed_frame::<Loose>(frame, None) else {
                panic!("expected the daemon's error");
            };
            assert!(error.contains("boom"));
        }
    }

    #[test]
    fn a_typed_read_falls_back_when_the_type_cannot_read_the_frame() {
        let Err(DaemonClientError::Daemon(error)) =
            typed_frame::<Vec<String>>(br#"{"error":"boom"}"#.to_vec(), None)
        else {
            panic!("expected the daemon's error");
        };
        assert!(error.contains("boom"));
        assert!(matches!(
            typed_frame::<Vec<String>>(
                br#"{"type":"UPDATE_PROGRESS_MESSAGE","message":"Hashing"}"#.to_vec(),
                None,
            )
            .unwrap(),
            Frame::Push(DaemonPush::UpdateProgressMessage { .. })
        ));
        assert!(matches!(
            typed_frame::<Vec<String>>(br#"{"a":1}"#.to_vec(), None),
            Err(DaemonClientError::Deserialize { .. })
        ));
        assert!(matches!(
            typed_frame::<Vec<String>>(br#"["a"]"#.to_vec(), None).unwrap(),
            Frame::Response(v) if v == ["a"]
        ));
    }

    #[test]
    fn reads_pushes_and_errors_sent_as_message_pack() {
        assert!(matches!(
            probe_push(&message_pack(
                serde_json::json!({ "type": "UPDATE_PROGRESS_MESSAGE", "message": "Hashing" })
            ))
            .unwrap(),
            Some(DaemonPush::UpdateProgressMessage { .. })
        ));
        assert!(
            probe_push(&message_pack(serde_json::json!(["a"])))
                .unwrap()
                .is_none()
        );
        assert!(
            checked_error(&message_pack(
                serde_json::json!({ "error": { "message": "boom" } })
            ))
            .unwrap()
            .unwrap()
            .contains("boom")
        );
        assert_eq!(
            checked_error(&message_pack(
                serde_json::json!({ "error": null, "projectGraph": {} })
            ))
            .unwrap(),
            None
        );
    }

    #[test]
    fn with_envelope_puts_the_envelope_first() {
        let envelope = DaemonEnvelope {
            workspace_root: Some("/repo".into()),
            env: None,
        };
        let out = with_envelope(br#"{"type":"GLOB","globs":[]}"#, &envelope).unwrap();
        assert_eq!(
            String::from_utf8(out).unwrap(),
            r#"{"workspaceRoot":"/repo","type":"GLOB","globs":[]}"#
        );
    }

    #[test]
    fn with_envelope_handles_an_empty_object_and_an_empty_envelope() {
        let root = DaemonEnvelope {
            workspace_root: Some("/repo".into()),
            env: None,
        };
        assert_eq!(
            with_envelope(b" { } ", &root).unwrap(),
            br#"{"workspaceRoot":"/repo" } "#.to_vec()
        );
        assert_eq!(
            with_envelope(br#"{"type":"PING"}"#, &DaemonEnvelope::default()).unwrap(),
            br#"{"type":"PING"}"#.to_vec()
        );
        assert!(with_envelope(b"[]", &root).is_err());
    }

    #[test]
    fn as_push_recognises_only_the_pushes_the_daemon_streams() {
        assert!(matches!(
            probe_push(br#"{"type":"UPDATE_PROGRESS_MESSAGE","message":"Hashing"}"#).unwrap(),
            Some(DaemonPush::UpdateProgressMessage { .. })
        ));
        assert!(matches!(
            probe_push(br#"{"type":"EMIT_LOG","level":"warn","message":"x"}"#).unwrap(),
            Some(DaemonPush::EmitLog { .. })
        ));
        for response in [
            &br#"{ "error": {"message":"boom"}, "projectGraph": null }"#[..],
            br#"["a"]"#,
            br#"{"type":"something-else"}"#,
            br#"{"type":1,"result":"ok"}"#,
            &[0xff, 0x0f],
        ] {
            assert!(probe_push(response).unwrap().is_none());
        }
    }

    #[test]
    fn response_error_reads_a_truthy_error_only() {
        assert!(
            checked_error(br#"{ "error": {"message":"boom"} }"#)
                .unwrap()
                .unwrap()
                .contains("boom")
        );
        for response in [
            &br#"{"error":null,"projectGraph":{}}"#[..],
            br#"{"error":""}"#,
            br#"["a"]"#,
            br#""1234""#,
        ] {
            assert_eq!(checked_error(response).unwrap(), None);
        }
    }
}
