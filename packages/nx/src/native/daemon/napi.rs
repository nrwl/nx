//! `NativeDaemonClient`, the JS face of the Rust daemon client. Messages,
//! responses and subscription data cross as serialized bytes, which
//! `parseMessage` reads on the JS side, so a project graph is not converted
//! value by value. Errors carry their details as JSON in the
//! message; see `daemon/client/native-client.ts`.

use napi::bindgen_prelude::*;
use napi::threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode};
use std::collections::HashMap;
use std::sync::Arc;

use super::client::{
    DaemonClient, DaemonClientHooks, DaemonClientOptions, EnvProvider, LogHandler,
};
use super::error::DaemonClientError;
use super::messages::{DaemonErrorDetails, EmitLogLevel};
use super::subscription::{SubscriptionEvent, SubscriptionHandle};

#[napi(object)]
pub struct NativeDaemonLog {
    pub level: String,
    pub message: String,
}

#[napi(object)]
pub struct NativeDaemonSubscriptionEvent {
    /// `data`, `error`, `watcherFailed`, `reconnecting`, `reconnected` or `closed`.
    pub kind: String,
    pub data: Option<Buffer>,
    pub code: Option<String>,
    pub message: Option<String>,
}

/// Held weakly: the client lives for the whole process and must not keep it
/// alive.
type Weak<T, R> = ThreadsafeFunction<T, R, T, Status, false, true>;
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
}

/// One registration; `unsubscribe` ends it.
#[napi]
pub struct NativeDaemonSubscription {
    handle: SubscriptionHandle,
}

#[napi]
impl NativeDaemonSubscription {
    #[napi]
    pub fn unsubscribe(&self) {
        self.handle.unsubscribe();
    }
}

#[napi]
impl NativeDaemonClient {
    #[napi(constructor)]
    pub fn new(
        options: DaemonClientOptions,
        #[napi(ts_arg_type = "() => Promise<Record<string, string>>")] spawn_env: Option<
            EnvCallback,
        >,
        #[napi(ts_arg_type = "() => Promise<Record<string, string>>")] client_env: Option<
            EnvCallback,
        >,
        #[napi(ts_arg_type = "(log: NativeDaemonLog) => void")] on_log: Option<LogCallback>,
        #[napi(ts_arg_type = "(pid: number | null) => void")] on_connected: Option<
            ConnectedCallback,
        >,
    ) -> Self {
        let hooks = DaemonClientHooks {
            spawn_env: spawn_env.map(env_provider),
            client_env: client_env.map(env_provider),
            on_log: on_log.map(log_handler),
            on_connected: on_connected.map(|callback| {
                Arc::new(move |pid: Option<u32>| {
                    callback.call(pid, ThreadsafeFunctionCallMode::NonBlocking);
                }) as super::client::ConnectedHandler
            }),
        };
        Self {
            client: DaemonClient::new(options, hooks),
        }
    }

    /// Sends a message, serialized without `workspaceRoot` or `env` as JSON or
    /// MessagePack, and resolves with the response bytes, which
    /// `parseMessage` reads.
    #[napi]
    pub async fn send(
        &self,
        message_type: String,
        message: Buffer,
        #[napi(ts_arg_type = "(message: string) => void")] on_progress: Option<ProgressCallback>,
    ) -> Result<Buffer> {
        let on_progress = on_progress.map(|callback| {
            Box::new(move |message: String| {
                callback.call(message, ThreadsafeFunctionCallMode::NonBlocking);
            }) as super::client::ProgressHandler
        });
        self.client
            .send(&message_type, message.to_vec(), on_progress)
            .await
            .map(Buffer::from)
            .map_err(to_napi)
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
        self.client.reset().await;
    }

    /// Resolves once the daemon acknowledges the registration.
    #[napi]
    pub async fn register_file_watcher(
        &self,
        config: String,
        #[napi(ts_arg_type = "(event: NativeDaemonSubscriptionEvent) => void")]
        callback: EventCallback,
    ) -> Result<NativeDaemonSubscription> {
        let config =
            serde_json::from_str(&config).map_err(|e| to_napi(DaemonClientError::Json(e)))?;
        let handle = self
            .client
            .register_file_watcher(config, forward(callback))
            .await
            .map_err(to_napi)?;
        Ok(NativeDaemonSubscription { handle })
    }

    #[napi]
    pub async fn register_project_graph_listener(
        &self,
        #[napi(ts_arg_type = "(event: NativeDaemonSubscriptionEvent) => void")]
        callback: EventCallback,
    ) -> Result<NativeDaemonSubscription> {
        let handle = self
            .client
            .register_project_graph_listener(forward(callback))
            .await
            .map_err(to_napi)?;
        Ok(NativeDaemonSubscription { handle })
    }
}

fn env_provider(callback: EnvCallback) -> EnvProvider {
    let callback = Arc::new(callback);
    Arc::new(move || {
        let callback = callback.clone();
        Box::pin(async move {
            callback
                .call_async(())
                .await
                .map_err(callback_error)?
                .await
                .map_err(callback_error)
        })
    })
}

fn log_handler(callback: LogCallback) -> LogHandler {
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
    })
}

fn forward(callback: EventCallback) -> super::subscription::SubscriptionCallback {
    Arc::new(move |event: SubscriptionEvent| {
        let (kind, data, code, message) = match event {
            SubscriptionEvent::Data(data) => ("data", Some(Buffer::from(data)), None, None),
            SubscriptionEvent::Error { code, message } => (
                "error",
                None,
                Some(<&str>::from(code).to_string()),
                Some(message),
            ),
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
    let mut details = DaemonErrorDetails {
        code: error.code(),
        message: error.to_string(),
        socket_path: None,
        detail: None,
        tail: None,
    };
    match &error {
        DaemonClientError::Connect {
            socket_path,
            message,
            ..
        } => {
            details.socket_path = Some(socket_path.to_string_lossy().into_owned());
            details.detail = Some(message.clone());
        }
        DaemonClientError::Deserialize { tail, .. } => {
            details.tail = Some(tail.clone());
        }
        _ => {}
    }
    let details = serde_json::to_string(&details).expect("error details serialize");
    napi::Error::new(Status::GenericFailure, details)
}
