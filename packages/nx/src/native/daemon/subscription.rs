//! The file watcher and project graph listener channels: one long-lived socket
//! each, shared by every subscriber, re-dialed when the daemon drops it.

use interprocess::local_socket::tokio::SendHalf;
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;
use tokio::sync::oneshot;
use tokio::task::JoinHandle;

use super::client::{Connection, DaemonClient, Inner, Poll, is_truthy, with_envelope};
use super::discovery;
use super::error::{DaemonClientError, Result};
use super::framing::{is_json, write_frame};
use super::messages::{DaemonEnvelope, DaemonPush, DaemonRequest, FileWatcherConfig};

/// A framing failure repeats on every redial, so a channel stops re-dialing
/// once this many land back to back without a message in between.
const MAX_CONSECUTIVE_FRAMING_FAILURES: u32 = 3;
pub(crate) const REGISTRATION_TIMEOUT: Duration = Duration::from_secs(60);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SubscriptionKind {
    FileWatcher,
    ProjectGraphListener,
}

#[derive(Debug, Clone, PartialEq)]
pub enum SubscriptionEvent {
    /// A notification, as the bytes the daemon sent: JSON for a file watcher,
    /// JSON or v8 for a project graph listener.
    Data(Vec<u8>),
    Error {
        code: String,
        message: String,
    },
    /// The daemon's workspace watcher died.
    WatcherFailed(String),
    Reconnecting,
    Reconnected,
    Closed,
}

pub type SubscriptionCallback = Arc<dyn Fn(SubscriptionEvent) + Send + Sync>;

struct Subscriber {
    callback: SubscriptionCallback,
    config: Option<FileWatcherConfig>,
    /// Set once the daemon has this subscription: on its acknowledgement for
    /// a file watcher, after the send for a graph listener. Only registered
    /// subscribers are replayed onto a new channel; one still registering
    /// sends its own registration.
    registered: bool,
}

#[derive(Default)]
struct State {
    subscribers: BTreeMap<u64, Subscriber>,
    next_id: u64,
    writer: Option<Arc<tokio::sync::Mutex<SendHalf>>>,
    reader: Option<JoinHandle<()>>,
    /// Bumped whenever the channel is replaced or closed, so a reader that
    /// outlives its channel cannot act on the new one.
    generation: u64,
    pending: HashMap<String, oneshot::Sender<Result<()>>>,
    framing_failures: u32,
    reconnecting: bool,
}

pub struct Subscriptions {
    kind: SubscriptionKind,
    state: Mutex<State>,
}

impl Subscriptions {
    pub(crate) fn new(kind: SubscriptionKind) -> Self {
        Self {
            kind,
            state: Mutex::new(State::default()),
        }
    }

    fn callbacks(&self) -> Vec<SubscriptionCallback> {
        self.state
            .lock()
            .unwrap()
            .subscribers
            .values()
            .map(|s| s.callback.clone())
            .collect()
    }

    fn emit(&self, event: SubscriptionEvent) {
        for callback in self.callbacks() {
            callback(event.clone());
        }
    }

    pub(crate) fn close_all(&self) {
        let mut state = self.state.lock().unwrap();
        state.subscribers.clear();
        Self::close_channel(&mut state);
    }

    /// Leaves the channel without a connection, as a reconnect in flight
    /// does, without starting one.
    #[cfg(test)]
    pub(crate) fn drop_connection(&self) {
        Self::close_channel(&mut self.state.lock().unwrap());
    }

    fn close_channel(state: &mut State) {
        state.generation += 1;
        state.writer = None;
        if let Some(reader) = state.reader.take() {
            reader.abort();
        }
        for (_, pending) in state.pending.drain() {
            let _ = pending.send(Err(DaemonClientError::RegistrationInterrupted));
        }
    }

    fn unsubscribe(&self, id: u64) {
        let mut state = self.state.lock().unwrap();
        state.subscribers.remove(&id);
        if state.subscribers.is_empty() {
            Self::close_channel(&mut state);
        }
    }

    fn install(
        &self,
        connection: Connection,
        client: &DaemonClient,
    ) -> Arc<tokio::sync::Mutex<SendHalf>> {
        let mut state = self.state.lock().unwrap();
        self.install_locked(&mut state, connection, client)
    }

    fn install_locked(
        &self,
        state: &mut State,
        connection: Connection,
        client: &DaemonClient,
    ) -> Arc<tokio::sync::Mutex<SendHalf>> {
        let (mut reader, writer) = connection.into_halves();
        let writer = Arc::new(tokio::sync::Mutex::new(writer));
        Self::close_channel(state);
        let generation = state.generation;
        let kind = self.kind;
        let weak = Arc::downgrade(&client.inner);
        state.writer = Some(writer.clone());
        state.reader = Some(tokio::spawn(async move {
            loop {
                let Some(inner) = weak.upgrade() else { return };
                let max = inner.max_message_size;
                drop(inner);
                let frame = super::framing::read_frame(&mut reader, max).await;
                let Some(inner) = weak.upgrade() else { return };
                let channel = channel_of(&inner, kind);
                match frame {
                    Ok(Some(frame)) => channel.on_frame(&inner, &frame),
                    Ok(None) => {
                        channel.on_close(&inner, generation);
                        return;
                    }
                    Err(error) => {
                        channel.on_read_error(&error, generation);
                        channel.on_close(&inner, generation);
                        return;
                    }
                }
            }
        }));
        writer
    }

    /// Registers the subscribers other than `id` on a channel a new
    /// subscription just installed, as the reconnect it replaced would have.
    async fn take_over_reconnect(
        &self,
        writer: &tokio::sync::Mutex<SendHalf>,
        client: &DaemonClient,
        id: u64,
    ) -> Result<()> {
        let (configs, callbacks): (Vec<_>, Vec<_>) = self
            .state
            .lock()
            .unwrap()
            .subscribers
            .iter()
            .filter(|(other, s)| **other != id && s.registered)
            .map(|(_, s)| (s.config.clone(), s.callback.clone()))
            .unzip();
        if callbacks.is_empty() {
            return Ok(());
        }
        if self.kind == SubscriptionKind::FileWatcher {
            for config in configs.into_iter().flatten() {
                send(writer, client, &register_message(config, None)?).await?;
            }
        }
        for callback in callbacks {
            callback(SubscriptionEvent::Reconnected);
        }
        Ok(())
    }

    fn on_frame(&self, inner: &Inner, frame: &[u8]) {
        // A recomputed graph is only forwarded, so it is not parsed here; JS
        // reads it, including when the daemon fell back to v8 for it.
        if self.kind == SubscriptionKind::ProjectGraphListener {
            self.state.lock().unwrap().framing_failures = 0;
            self.emit(SubscriptionEvent::Data(frame.to_vec()));
            return;
        }
        if !is_json(frame) {
            self.emit(SubscriptionEvent::Error {
                code: "DAEMON_DESERIALIZE".into(),
                message: "The Nx daemon sent a v8-serialized message, which the native client cannot read.".into(),
            });
            return;
        }

        let value: Value = match serde_json::from_slice(frame) {
            Ok(value) => value,
            Err(e) => {
                self.emit(SubscriptionEvent::Error {
                    code: "DAEMON_DESERIALIZE".into(),
                    message: e.to_string(),
                });
                return;
            }
        };
        let is_push = matches!(
            value.get("type").and_then(Value::as_str),
            Some("FILE_WATCHER_REGISTERED" | "FILE_WATCHER_REGISTRATION_FAILED" | "EMIT_LOG")
        );
        if is_push && let Ok(push) = serde_json::from_value::<DaemonPush>(value.clone()) {
            match push {
                DaemonPush::FileWatcherRegistered { registration_id } => {
                    self.settle(&registration_id, Ok(()));
                    return;
                }
                DaemonPush::FileWatcherRegistrationFailed {
                    registration_id,
                    message,
                } => {
                    self.settle(
                        &registration_id,
                        Err(DaemonClientError::RegistrationFailed(message)),
                    );
                    return;
                }
                DaemonPush::EmitLog { level, message } => {
                    self.state.lock().unwrap().framing_failures = 0;
                    if let Some(handler) = &inner.options.on_log {
                        handler(level, message);
                    }
                    return;
                }
                DaemonPush::UpdateProgress { .. } => {}
            }
        }
        self.state.lock().unwrap().framing_failures = 0;

        if let Some(failure) = value.get("watcherError").filter(|v| is_truthy(v)) {
            let message = failure
                .as_str()
                .map(str::to_string)
                .unwrap_or_else(|| failure.to_string());
            self.emit(SubscriptionEvent::WatcherFailed(message));
            return;
        }
        if let Some(error) = value.get("error").filter(|v| is_truthy(v)) {
            let message = error
                .get("message")
                .and_then(Value::as_str)
                .map(str::to_string)
                .unwrap_or_else(|| error.to_string());
            self.emit(SubscriptionEvent::Error {
                code: "DAEMON_ERROR".into(),
                message,
            });
            return;
        }
        self.emit(SubscriptionEvent::Data(frame.to_vec()));
    }

    fn settle(&self, registration_id: &str, result: Result<()>) {
        let mut state = self.state.lock().unwrap();
        if let Some(pending) = state.pending.remove(registration_id) {
            // Marked on the reader, before any later close can start a
            // reconnect that would leave this subscriber out.
            if result.is_ok()
                && let Some(subscriber) = registration_id
                    .parse()
                    .ok()
                    .and_then(|id| state.subscribers.get_mut(&id))
            {
                subscriber.registered = true;
            }
            let _ = pending.send(result);
        }
    }

    fn on_read_error(&self, error: &DaemonClientError, generation: u64) {
        {
            let mut state = self.state.lock().unwrap();
            if state.generation != generation {
                return;
            }
            if matches!(error, DaemonClientError::Framing(_)) {
                state.framing_failures += 1;
            }
        }
        self.emit(SubscriptionEvent::Error {
            code: error.code().into(),
            message: error.to_string(),
        });
    }

    fn on_close(&self, inner: &Arc<Inner>, generation: u64) {
        {
            let mut state = self.state.lock().unwrap();
            if state.generation != generation {
                return;
            }
            state.writer = None;
            state.reader = None;
            // A close during a reconnect must start another one.
            state.reconnecting = false;
            for (_, pending) in state.pending.drain() {
                let _ = pending.send(Err(DaemonClientError::RegistrationInterrupted));
            }
        }
        self.emit(SubscriptionEvent::Reconnecting);
        let client = DaemonClient {
            inner: inner.clone(),
        };
        let kind = self.kind;
        tokio::spawn(async move {
            channel_of(&client.inner, kind).reconnect(&client).await;
        });
    }

    /// Ends the channel for good: subscribers hear `event` and are released,
    /// so nothing they hold keeps the process alive.
    fn finish(&self, event: SubscriptionEvent) {
        self.emit(event);
        let mut state = self.state.lock().unwrap();
        state.reconnecting = false;
        state.subscribers.clear();
        Self::close_channel(&mut state);
    }

    async fn reconnect(&self, client: &DaemonClient) {
        let generation = {
            let mut state = self.state.lock().unwrap();
            // A writer means a new registration already replaced the channel.
            if state.reconnecting || state.subscribers.is_empty() || state.writer.is_some() {
                return;
            }
            if state.framing_failures >= MAX_CONSECUTIVE_FRAMING_FAILURES {
                drop(state);
                self.finish(SubscriptionEvent::Closed);
                return;
            }
            state.reconnecting = true;
            state.generation
        };
        match client.wait_for_server(false, None).await {
            Ok(Poll::Connected(connection)) => {
                match self.resubscribe(connection, client, generation).await {
                    Resubscribed::Done => self.emit(SubscriptionEvent::Reconnected),
                    Resubscribed::Abandoned => {}
                    Resubscribed::Failed => self.finish(SubscriptionEvent::Closed),
                }
            }
            Ok(Poll::Unavailable { .. }) => {
                self.finish_if_current(generation, SubscriptionEvent::Closed)
            }
            Err(error) => self.finish_if_current(
                generation,
                SubscriptionEvent::Error {
                    code: error.code().into(),
                    message: error.to_string(),
                },
            ),
        }
    }

    /// `finish`, unless a newer channel replaced the one this reconnect
    /// began for.
    fn finish_if_current(&self, generation: u64, event: SubscriptionEvent) {
        {
            let mut state = self.state.lock().unwrap();
            if state.generation != generation {
                state.reconnecting = false;
                return;
            }
        }
        self.finish(event);
    }

    /// Installs the new channel unless the subscriptions ended or another
    /// channel replaced the one this reconnect began for.
    async fn resubscribe(
        &self,
        connection: Connection,
        client: &DaemonClient,
        generation: u64,
    ) -> Resubscribed {
        let (writer, messages) = {
            let mut state = self.state.lock().unwrap();
            if state.generation != generation || state.subscribers.is_empty() {
                state.reconnecting = false;
                return Resubscribed::Abandoned;
            }
            let messages: Vec<Value> = match self.kind {
                SubscriptionKind::FileWatcher => state
                    .subscribers
                    .values()
                    .filter(|s| s.registered)
                    .filter_map(|s| s.config.clone())
                    .map(|config| register_message(config, None))
                    .collect::<Result<_>>()
                    .unwrap_or_default(),
                SubscriptionKind::ProjectGraphListener => {
                    vec![json!({ "type": "REGISTER_PROJECT_GRAPH_LISTENER" })]
                }
            };
            (
                self.install_locked(&mut state, connection, client),
                messages,
            )
        };
        for message in messages {
            if send(&writer, client, &message).await.is_err() {
                return Resubscribed::Failed;
            }
        }
        Resubscribed::Done
    }
}

enum Resubscribed {
    Done,
    Abandoned,
    Failed,
}

fn register_message(config: FileWatcherConfig, registration_id: Option<String>) -> Result<Value> {
    Ok(serde_json::to_value(DaemonRequest::RegisterFileWatcher {
        config,
        registration_id,
    })?)
}

fn channel_of(inner: &Inner, kind: SubscriptionKind) -> &Subscriptions {
    match kind {
        SubscriptionKind::FileWatcher => &inner.file_watchers,
        SubscriptionKind::ProjectGraphListener => &inner.graph_listeners,
    }
}

async fn send(
    writer: &tokio::sync::Mutex<SendHalf>,
    client: &DaemonClient,
    message: &Value,
) -> Result<()> {
    let envelope = DaemonEnvelope {
        workspace_root: Some(client.inner.options.workspace_root.clone()),
        env: None,
    };
    let payload = with_envelope(&serde_json::to_vec(message)?, &envelope)?;
    write_frame(&mut *writer.lock().await, &payload).await
}

/// Ends a subscription when unsubscribed.
pub struct SubscriptionHandle {
    client: Weak<Inner>,
    kind: SubscriptionKind,
    id: u64,
}

impl SubscriptionHandle {
    pub fn unsubscribe(&self) {
        if let Some(inner) = self.client.upgrade() {
            channel_of(&inner, self.kind).unsubscribe(self.id);
        }
    }
}

impl DaemonClient {
    /// `registerFileWatcher` after its graph check: the daemon has
    /// acknowledged the registration when this returns.
    pub async fn register_file_watcher(
        &self,
        config: FileWatcherConfig,
        callback: SubscriptionCallback,
    ) -> Result<SubscriptionHandle> {
        self.subscribe(SubscriptionKind::FileWatcher, Some(config), callback)
            .await
    }

    pub async fn register_project_graph_listener(
        &self,
        callback: SubscriptionCallback,
    ) -> Result<SubscriptionHandle> {
        self.subscribe(SubscriptionKind::ProjectGraphListener, None, callback)
            .await
    }

    async fn subscribe(
        &self,
        kind: SubscriptionKind,
        config: Option<FileWatcherConfig>,
        callback: SubscriptionCallback,
    ) -> Result<SubscriptionHandle> {
        let channel = channel_of(&self.inner, kind);
        let id = {
            let mut state = channel.state.lock().unwrap();
            let id = state.next_id;
            state.next_id += 1;
            state.subscribers.insert(
                id,
                Subscriber {
                    callback,
                    config: config.clone(),
                    registered: false,
                },
            );
            id
        };
        let handle = SubscriptionHandle {
            client: Arc::downgrade(&self.inner),
            kind,
            id,
        };

        let result = self.register(channel, kind, id, config).await;
        if result.is_err() {
            channel.unsubscribe(id);
        }
        result.map(|()| handle)
    }

    async fn register(
        &self,
        channel: &Subscriptions,
        kind: SubscriptionKind,
        id: u64,
        config: Option<FileWatcherConfig>,
    ) -> Result<()> {
        let queue = self.queue().await;
        let existing = channel.state.lock().unwrap().writer.clone();
        let writer = match existing {
            Some(writer) => writer,
            None => {
                let (connection, pid) = self.connect_or_start().await?;
                if let Some(handler) = &self.inner.options.on_connected {
                    handler(pid.or_else(|| discovery::process_id(&self.inner.options.daemon_dir)));
                }
                let writer = channel.install(connection, self);
                // Registered subscribers here are waiting on a reconnect this
                // connection replaces; unregistered ones send their own.
                channel.take_over_reconnect(&writer, self, id).await?;
                writer
            }
        };
        drop(queue);

        match kind {
            SubscriptionKind::ProjectGraphListener => {
                send(
                    &writer,
                    self,
                    &json!({ "type": "REGISTER_PROJECT_GRAPH_LISTENER" }),
                )
                .await?;
                if let Some(subscriber) = channel.state.lock().unwrap().subscribers.get_mut(&id) {
                    subscriber.registered = true;
                }
                Ok(())
            }
            SubscriptionKind::FileWatcher => {
                let registration_id = id.to_string();
                let (tx, rx) = oneshot::channel();
                channel
                    .state
                    .lock()
                    .unwrap()
                    .pending
                    .insert(registration_id.clone(), tx);
                let Some(config) = config else {
                    return Err(DaemonClientError::Callback(
                        "A file watcher registration needs a config".into(),
                    ));
                };
                let message = register_message(config, Some(registration_id.clone()))?;
                if let Err(error) = send(&writer, self, &message).await {
                    channel
                        .state
                        .lock()
                        .unwrap()
                        .pending
                        .remove(&registration_id);
                    return Err(error);
                }
                match tokio::time::timeout(self.inner.registration_timeout, rx).await {
                    Ok(Ok(result)) => result,
                    Ok(Err(_)) => Err(DaemonClientError::RegistrationInterrupted),
                    Err(_) => {
                        channel
                            .state
                            .lock()
                            .unwrap()
                            .pending
                            .remove(&registration_id);
                        Err(DaemonClientError::RegistrationTimeout)
                    }
                }
            }
        }
    }
}
