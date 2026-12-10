//! `NativeDaemonClient`, the JS face of the Rust daemon client. Messages cross
//! as JSON strings, and responses and subscription data come back parsed.
//! Errors carry their details as JSON in the message; see
//! `daemon/client/native-client.ts`.

use napi::bindgen_prelude::*;
use napi::threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode};
use serde_json::Value;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;

use super::client::{
    DaemonClient, DaemonClientHooks, DaemonClientOptions, EnvProvider, LogHandler, parse_frame,
};
use super::error::DaemonClientError;
use super::launcher::DaemonLauncher;
use super::messages::{DaemonErrorCode, DaemonErrorDetails, EmitLogLevel};
use super::subscription::{SubscriptionEvent, SubscriptionHandle};
use crate::native::daemon_environment::{daemon_env, daemon_spawn_env, defined};
use crate::native::utils::native_experiment::native_experiment_enabled;
use crate::native::utils::socket_path::workspace_data_directory;

#[napi(object)]
pub struct NativeDaemonClientOptions {
    pub workspace_root: String,
    pub nx_version: String,
    /// A plugin worker never starts a daemon or reflects its environment, and
    /// a lost connection is final for it.
    pub is_plugin_worker: bool,
    /// The script this process's Node runs to start a daemon.
    pub daemon_script: String,
    /// Node arguments that precede the script.
    pub node_args: Vec<String>,
}

#[napi(object)]
pub struct NativeDaemonSubscriptionEvent {
    /// `data`, `error`, `watcherFailed`, `reconnecting`, `reconnected` or `closed`.
    pub kind: String,
    pub data: Option<Value>,
    pub code: Option<DaemonErrorCode>,
    pub message: Option<String>,
}

/// Held weakly: the client lives for the whole process and must not keep it
/// alive.
type Weak<T, R> = ThreadsafeFunction<T, R, T, Status, false, true>;
type EnvCallback = Weak<(), HashMap<String, Option<String>>>;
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
    /// `process_env` returns `process.env`, which is read on the JS thread
    /// whenever the client builds a daemon environment from it.
    #[napi(constructor)]
    pub fn new(
        options: NativeDaemonClientOptions,
        #[napi(ts_arg_type = "() => NodeJS.ProcessEnv")] process_env: EnvCallback,
        #[napi(ts_arg_type = "(pid: number | null) => void")] on_connected: Option<
            ConnectedCallback,
        >,
    ) -> Result<Self> {
        let process_env = env_provider(process_env);
        let hooks = DaemonClientHooks {
            spawn_env: Some(derived_env(&process_env, daemon_spawn_env)),
            client_env: Some(derived_env(&process_env, daemon_env)),
            on_log: Some(Arc::new(log_to_tracing) as LogHandler),
            on_connected: on_connected.map(|callback| {
                Arc::new(move |pid: Option<u32>| {
                    callback.call(pid, ThreadsafeFunctionCallMode::NonBlocking);
                }) as super::client::ConnectedHandler
            }),
        };
        Ok(Self {
            client: DaemonClient::new(client_options(options)?, hooks),
        })
    }

    /// Sends a message, a JSON object without `workspaceRoot` or `env`, and
    /// resolves with the parsed response.
    #[napi]
    pub async fn send(
        &self,
        message_type: String,
        message: String,
        #[napi(ts_arg_type = "(message: string) => void")] on_progress: Option<ProgressCallback>,
    ) -> Result<Value> {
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
        parse_frame(&response).map_err(to_napi)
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

/// Options built from what JS passes: Node runs the daemon script from the
/// workspace root, logging to `<daemon dir>/daemon.log`. Read on the JS
/// thread, so reading this process's environment here is safe.
fn client_options(options: NativeDaemonClientOptions) -> Result<DaemonClientOptions> {
    let daemon_dir = workspace_data_directory(&options.workspace_root, None).join("d");
    let launcher = DaemonLauncher {
        program: std::env::current_exe()?,
        args: options
            .node_args
            .into_iter()
            .chain([options.daemon_script])
            .collect(),
        cwd: PathBuf::from(&options.workspace_root),
        log_file: daemon_dir.join("daemon.log"),
    };
    Ok(DaemonClientOptions {
        launcher: (!options.is_plugin_worker).then_some(launcher),
        workspace_root: options.workspace_root,
        daemon_dir,
        nx_version: options.nx_version,
        is_plugin_worker: options.is_plugin_worker,
        native_experiment: native_experiment_enabled(),
    })
}

fn env_provider(callback: EnvCallback) -> EnvProvider {
    let callback = Arc::new(callback);
    Arc::new(move || {
        let callback = callback.clone();
        Box::pin(async move {
            callback
                .call_async(())
                .await
                .map(defined)
                .map_err(callback_error)
        })
    })
}

/// A daemon environment built from the current `process.env`.
fn derived_env(
    process_env: &EnvProvider,
    build: fn(&HashMap<String, String>) -> HashMap<String, String>,
) -> EnvProvider {
    let process_env = process_env.clone();
    Arc::new(move || {
        let process_env = process_env.clone();
        Box::pin(async move { Ok(build(&process_env().await?)) })
    })
}

fn log_to_tracing(level: EmitLogLevel, message: String) {
    match level {
        EmitLogLevel::Log => tracing::info!("{message}"),
        EmitLogLevel::Warn => tracing::warn!("{message}"),
        EmitLogLevel::Error => tracing::error!("{message}"),
    }
}

fn forward(callback: EventCallback) -> super::subscription::SubscriptionCallback {
    Arc::new(move |event: SubscriptionEvent| {
        callback.call(to_js_event(event), ThreadsafeFunctionCallMode::NonBlocking);
    })
}

/// A data event's frame that does not parse becomes an error event.
fn to_js_event(event: SubscriptionEvent) -> NativeDaemonSubscriptionEvent {
    let (kind, data, code, message) = match event {
        SubscriptionEvent::Data(data) => match parse_frame(&data) {
            Ok(data) => ("data", Some(data), None, None),
            Err(error) => ("error", None, Some(error.code()), Some(error.to_string())),
        },
        SubscriptionEvent::Error { code, message } => ("error", None, Some(code), Some(message)),
        SubscriptionEvent::WatcherFailed(message) => ("watcherFailed", None, None, Some(message)),
        SubscriptionEvent::Reconnecting => ("reconnecting", None, None, None),
        SubscriptionEvent::Reconnected => ("reconnected", None, None, None),
        SubscriptionEvent::Closed => ("closed", None, None, None),
    };
    NativeDaemonSubscriptionEvent {
        kind: kind.into(),
        data,
        code,
        message,
    }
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

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn options(is_plugin_worker: bool) -> NativeDaemonClientOptions {
        NativeDaemonClientOptions {
            workspace_root: "/repo".into(),
            nx_version: "1.0.0".into(),
            is_plugin_worker,
            daemon_script: "/nx/daemon/server/start.js".into(),
            node_args: vec!["--conditions".into(), "dev".into()],
        }
    }

    #[test]
    fn starts_the_daemon_script_with_node_from_the_workspace_root() {
        let options = client_options(options(false)).unwrap();
        let launcher = options.launcher.unwrap();

        assert_eq!(launcher.program, std::env::current_exe().unwrap());
        assert_eq!(
            launcher.args,
            ["--conditions", "dev", "/nx/daemon/server/start.js"]
        );
        assert_eq!(launcher.cwd, PathBuf::from("/repo"));
        assert_eq!(launcher.log_file, options.daemon_dir.join("daemon.log"));
        assert!(options.daemon_dir.ends_with("d"));
    }

    #[test]
    fn a_plugin_worker_gets_no_launcher() {
        assert!(client_options(options(true)).unwrap().launcher.is_none());
    }

    #[test]
    fn data_events_arrive_parsed() {
        let event = to_js_event(SubscriptionEvent::Data(br#"{"projectGraph":{}}"#.to_vec()));

        assert_eq!(event.kind, "data");
        assert_eq!(event.data, Some(json!({ "projectGraph": {} })));
    }

    #[test]
    fn a_data_event_that_does_not_parse_becomes_an_error() {
        let event = to_js_event(SubscriptionEvent::Data(b"{nope".to_vec()));

        assert_eq!(event.kind, "error");
        assert_eq!(event.code, Some(DaemonErrorCode::DaemonDeserialize));
        assert!(event.data.is_none());
    }
}
