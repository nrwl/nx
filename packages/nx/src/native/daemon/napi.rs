//! `NativeDaemonClient`, the JS face of the Rust daemon client. Messages and
//! responses cross as JSON strings so a project graph is not converted value
//! by value. Errors carry their details as JSON in the message; see
//! `daemon/client/native-client.ts`.

use napi::bindgen_prelude::*;
use napi::threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode};
use serde_json::json;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use super::client::{DaemonClient, DaemonClientOptions, DaemonLauncher};
use super::error::DaemonClientError;
use super::messages::EmitLogLevel;
use super::subscription::{SubscriptionEvent, SubscriptionHandle};

#[napi(object)]
pub struct NativeDaemonClientOptions {
    pub workspace_root: String,
    pub daemon_dir: String,
    pub nx_version: String,
    pub is_plugin_worker: bool,
}

#[napi(object)]
pub struct NativeDaemonLauncher {
    pub program: String,
    pub args: Vec<String>,
    pub env: HashMap<String, String>,
    pub cwd: String,
    pub log_file: String,
}

#[napi(object)]
pub struct NativeDaemonLog {
    pub level: String,
    pub message: String,
}

#[napi(object)]
pub struct NativeDaemonSubscriptionEvent {
    /// `data`, `error`, `watcherFailed`, `reconnecting`, `reconnected` or `closed`.
    pub kind: String,
    pub data: Option<String>,
    pub code: Option<String>,
    pub message: Option<String>,
}

/// Held weakly: the client lives for the whole process and must not keep it
/// alive.
type Weak<T, R> = ThreadsafeFunction<T, R, T, Status, false, true>;
type LauncherCallback = Weak<(), Promise<NativeDaemonLauncher>>;
type EnvCallback = Weak<(), Promise<HashMap<String, String>>>;
type LogCallback = Weak<NativeDaemonLog, Unknown<'static>>;
type ConnectedCallback = Weak<Option<u32>, Unknown<'static>>;
type ProgressCallback = ThreadsafeFunction<String, Unknown<'static>, String, Status, false>;
type EventCallback = ThreadsafeFunction<
    NativeDaemonSubscriptionEvent,
    Unknown<'static>,
    NativeDaemonSubscriptionEvent,
    Status,
    false,
>;

#[napi]
pub struct NativeDaemonClient {
    client: DaemonClient,
    subscriptions: Arc<Mutex<HashMap<u32, SubscriptionHandle>>>,
    next_subscription: Arc<Mutex<u32>>,
}

#[napi]
impl NativeDaemonClient {
    #[napi(constructor)]
    pub fn new(
        options: NativeDaemonClientOptions,
        #[napi(ts_arg_type = "() => Promise<NativeDaemonLauncher>")] launcher: Option<
            LauncherCallback,
        >,
        #[napi(ts_arg_type = "() => Promise<Record<string, string>>")] client_env: Option<
            EnvCallback,
        >,
        #[napi(ts_arg_type = "(log: NativeDaemonLog) => void")] on_log: Option<LogCallback>,
        #[napi(ts_arg_type = "(pid: number | null) => void")] on_connected: Option<
            ConnectedCallback,
        >,
    ) -> Self {
        let launcher = launcher.map(Arc::new).map(|callback| {
            Arc::new(move || {
                let callback = callback.clone();
                Box::pin(async move {
                    let launcher = callback
                        .call_async(())
                        .await
                        .map_err(callback_error)?
                        .await
                        .map_err(callback_error)?;
                    Ok(DaemonLauncher {
                        program: launcher.program.into(),
                        args: launcher.args,
                        env: launcher.env,
                        cwd: launcher.cwd.into(),
                        log_file: launcher.log_file.into(),
                    })
                }) as super::client::BoxFuture<_>
            }) as super::client::LauncherProvider
        });
        let client_env = client_env.map(Arc::new).map(|callback| {
            Arc::new(move || {
                let callback = callback.clone();
                Box::pin(async move {
                    callback
                        .call_async(())
                        .await
                        .map_err(callback_error)?
                        .await
                        .map_err(callback_error)
                }) as super::client::BoxFuture<_>
            }) as super::client::EnvProvider
        });
        let on_log = on_log.map(|callback| {
            Arc::new(move |level: EmitLogLevel, message: String| {
                let level = match level {
                    EmitLogLevel::Log => "log",
                    EmitLogLevel::Warn => "warn",
                    EmitLogLevel::Error => "error",
                };
                callback.call(
                    NativeDaemonLog {
                        level: level.into(),
                        message,
                    },
                    ThreadsafeFunctionCallMode::NonBlocking,
                );
            }) as super::client::LogHandler
        });
        let on_connected = on_connected.map(|callback| {
            Arc::new(move |pid: Option<u32>| {
                callback.call(pid, ThreadsafeFunctionCallMode::NonBlocking);
            }) as super::client::ConnectedHandler
        });

        Self {
            client: DaemonClient::new(DaemonClientOptions {
                workspace_root: options.workspace_root,
                daemon_dir: options.daemon_dir.into(),
                nx_version: options.nx_version,
                is_plugin_worker: options.is_plugin_worker,
                launcher,
                client_env,
                on_log,
                on_connected,
            }),
            subscriptions: Arc::default(),
            next_subscription: Arc::default(),
        }
    }

    /// Sends a message, a JSON object without `workspaceRoot` or `env`, and
    /// resolves with the response JSON.
    #[napi]
    pub async fn send(
        &self,
        message_type: String,
        message: String,
        #[napi(ts_arg_type = "(message: string) => void")] on_progress: Option<ProgressCallback>,
    ) -> Result<String> {
        let on_progress = on_progress.map(|callback| {
            Box::new(move |message: String| {
                callback.call(message, ThreadsafeFunctionCallMode::NonBlocking);
            }) as super::client::ProgressHandler
        });
        let response = self
            .client
            .send(&message_type, message.into_bytes(), on_progress)
            .await
            .map_err(to_napi)?;
        String::from_utf8(response).map_err(|e| to_napi(DaemonClientError::Callback(e.to_string())))
    }

    #[napi]
    pub async fn is_server_available(&self) -> Result<bool> {
        self.client.is_server_available().await.map_err(to_napi)
    }

    #[napi]
    pub async fn start_in_background(&self) -> Result<u32> {
        self.client.start_in_background().await.map_err(to_napi)
    }

    #[napi]
    pub fn stop(&self) -> Result<()> {
        self.client.stop().map_err(to_napi)
    }

    #[napi]
    pub async fn reset(&self) {
        self.subscriptions.lock().unwrap().clear();
        self.client.reset().await;
    }

    /// Resolves with an id for `unsubscribe` once the daemon acknowledges.
    #[napi]
    pub async fn register_file_watcher(
        &self,
        config: String,
        #[napi(ts_arg_type = "(event: NativeDaemonSubscriptionEvent) => void")]
        callback: EventCallback,
    ) -> Result<u32> {
        let config =
            serde_json::from_str(&config).map_err(|e| to_napi(DaemonClientError::Json(e)))?;
        let handle = self
            .client
            .register_file_watcher(config, forward(callback))
            .await
            .map_err(to_napi)?;
        Ok(self.track(handle))
    }

    #[napi]
    pub async fn register_project_graph_listener(
        &self,
        #[napi(ts_arg_type = "(event: NativeDaemonSubscriptionEvent) => void")]
        callback: EventCallback,
    ) -> Result<u32> {
        let handle = self
            .client
            .register_project_graph_listener(forward(callback))
            .await
            .map_err(to_napi)?;
        Ok(self.track(handle))
    }

    #[napi]
    pub fn unsubscribe(&self, id: u32) {
        if let Some(handle) = self.subscriptions.lock().unwrap().remove(&id) {
            handle.unsubscribe();
        }
    }

    fn track(&self, handle: SubscriptionHandle) -> u32 {
        let mut next = self.next_subscription.lock().unwrap();
        let id = *next;
        *next += 1;
        self.subscriptions.lock().unwrap().insert(id, handle);
        id
    }
}

fn forward(callback: EventCallback) -> super::subscription::SubscriptionCallback {
    Arc::new(move |event: SubscriptionEvent| {
        let (kind, data, code, message) = match event {
            SubscriptionEvent::Data(data) => (
                "data",
                Some(String::from_utf8_lossy(&data).into_owned()),
                None,
                None,
            ),
            SubscriptionEvent::Error { code, message } => {
                ("error", None, Some(code), Some(message))
            }
            SubscriptionEvent::WatcherFailed(message) => {
                ("watcherFailed", None, None, Some(message))
            }
            SubscriptionEvent::Reconnecting => ("reconnecting", None, None, None),
            SubscriptionEvent::Reconnected => ("reconnected", None, None, None),
            SubscriptionEvent::Closed => ("closed", None, None, None),
        };
        callback.call(
            NativeDaemonSubscriptionEvent {
                kind: kind.into(),
                data,
                code,
                message,
            },
            ThreadsafeFunctionCallMode::NonBlocking,
        );
    })
}

fn callback_error(error: napi::Error) -> DaemonClientError {
    DaemonClientError::Callback(error.reason.clone())
}

/// The error's details as JSON, for `native-client.ts` to rebuild the error
/// the TS client throws.
fn to_napi(error: DaemonClientError) -> napi::Error {
    let mut details = json!({
        "code": error.code(),
        "message": error.to_string(),
    });
    match &error {
        DaemonClientError::Connect {
            socket_path,
            message,
            ..
        } => {
            details["socketPath"] = json!(socket_path);
            details["detail"] = json!(message);
        }
        DaemonClientError::Daemon(raw) => {
            details["daemonError"] = serde_json::from_str(raw).unwrap_or(json!(raw));
        }
        DaemonClientError::Deserialize { tail, .. } => {
            details["tail"] = json!(tail);
        }
        _ => {}
    }
    napi::Error::new(Status::GenericFailure, details.to_string())
}
