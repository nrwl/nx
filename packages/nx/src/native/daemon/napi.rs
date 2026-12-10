//! `NativeDaemonClient`, the JS face of the Rust daemon client: one method
//! per daemon request. Small arguments and results cross as napi values. TS
//! domain objects (graphs, tasks, plugin contexts) cross as JSON text, which
//! the side that owns them parses; napi converts a parsed value field by
//! field and refuses one over a million values. Errors carry their details as
//! JSON in the message; see `daemon/client/native-client.ts`.

use napi::bindgen_prelude::*;
use napi::threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode};
use serde_json::Value;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;

use super::client::{
    DaemonClient, DaemonClientHooks, DaemonClientOptions, LogHandler, ProgressHandler,
};
use super::error::DaemonClientError;
use super::launcher::DaemonLauncher;
use super::messages::{
    ConfigureAiAgentsStatusResponse, DaemonErrorCode, DaemonErrorDetails, DaemonRequest,
    EmitLogLevel, NxConsoleStatusResponse, RegisteredSyncGenerators,
    ResetConfigureAiAgentsStatusResponse, SetNxConsolePreferenceAndInstallResponse, SharedTaskEnvs,
    UltracacheConfigurationVersion,
};
use super::subscription::{SubscriptionEvent, SubscriptionHandle};
use crate::native::daemon_environment::{daemon_env, daemon_spawn_env};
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

/// What `hashTasks` and `hashTasksUpfront` send. `runner_options`, `tasks`
/// and `task_graph` are JSON.
#[napi(object, object_to_js = false)]
pub struct NativeHashTasksRequest {
    pub runner_options: String,
    pub tasks: String,
    pub task_graph: String,
    pub task_envs: SharedTaskEnvs,
    pub cwd: String,
    pub collect_inputs: Option<bool>,
    pub ultracache_configurations_version: Option<UltracacheConfigurationVersion>,
}

#[napi(object)]
pub struct NativeDaemonSubscriptionEvent {
    /// `data`, `error`, `watcherFailed`, `reconnecting`, `reconnected` or `closed`.
    pub kind: String,
    /// The JSON the daemon sent.
    pub data: Option<String>,
    pub code: Option<DaemonErrorCode>,
    pub message: Option<String>,
}

/// Held weakly: the client lives for the whole process and must not keep it
/// alive.
type Weak<T, R> = ThreadsafeFunction<T, R, T, Status, false, true>;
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
    /// The environment is read once, here on the JS thread: Node writes
    /// `process.env` into the C environment without the lock Rust's env reads
    /// take, so reading it from a tokio thread can race a write and crash. It
    /// describes this client to the daemon on its first message, so later
    /// changes in this process do not need to reach it.
    #[napi(constructor)]
    pub fn new(
        options: NativeDaemonClientOptions,
        #[napi(ts_arg_type = "(pid: number | null) => void")] on_connected: Option<
            ConnectedCallback,
        >,
    ) -> Result<Self> {
        let env: HashMap<String, String> = std::env::vars_os()
            .filter_map(|(key, value)| Some((key.into_string().ok()?, value.into_string().ok()?)))
            .collect();
        let hooks = DaemonClientHooks {
            spawn_env: Some(daemon_spawn_env(&env)),
            client_env: Some(daemon_env(&env)),
            on_log: Some(Arc::new(print_log) as LogHandler),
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

    #[napi]
    pub async fn request_shutdown(&self) -> Result<()> {
        self.call::<Value>(DaemonRequest::RequestShutdown, None)
            .await
            .map(drop)
    }

    /// `{ projectGraph, sourceMaps }` as JSON.
    #[napi]
    pub async fn get_project_graph_and_source_maps(
        &self,
        #[napi(ts_arg_type = "(message: string) => void")] on_progress: Option<ProgressCallback>,
    ) -> Result<String> {
        self.call_json(DaemonRequest::RequestProjectGraph, on_progress)
            .await
    }

    /// The hashes as JSON.
    #[napi]
    pub async fn hash_tasks(&self, request: NativeHashTasksRequest) -> Result<String> {
        let request = DaemonRequest::HashTasks {
            runner_options: json(&request.runner_options)?,
            task_envs: request.task_envs,
            tasks: json(&request.tasks)?,
            task_graph: json(&request.task_graph)?,
            cwd: request.cwd,
            collect_inputs: request.collect_inputs,
            ultracache_configurations_version: request.ultracache_configurations_version,
        };
        self.call_json(request, None).await
    }

    /// The hashes by task id as JSON.
    #[napi]
    pub async fn hash_tasks_upfront(&self, request: NativeHashTasksRequest) -> Result<String> {
        let request = DaemonRequest::HashTasksUpfront {
            runner_options: json(&request.runner_options)?,
            task_envs: request.task_envs,
            tasks: json(&request.tasks)?,
            task_graph: json(&request.task_graph)?,
            cwd: request.cwd,
            collect_inputs: request.collect_inputs,
            ultracache_configurations_version: request.ultracache_configurations_version,
        };
        self.call_json(request, None).await
    }

    /// `data` and the result are JSON.
    #[napi]
    pub async fn process_in_background(
        &self,
        require_path: String,
        data: String,
    ) -> Result<String> {
        let request = DaemonRequest::ProcessInBackground {
            require_path,
            data: json(&data)?,
        };
        self.call_json(request, None).await
    }

    /// `entries` is JSON.
    #[napi]
    pub async fn record_outputs_hash_batch(&self, entries: String) -> Result<()> {
        let request = DaemonRequest::RecordOutputsHashBatch {
            data: json(&entries)?,
        };
        self.call::<Value>(request, None).await.map(drop)
    }

    /// `entries` is JSON.
    #[napi]
    pub async fn outputs_hashes_match_batch(&self, entries: String) -> Result<Vec<bool>> {
        let request = DaemonRequest::OutputsHashesMatchBatch {
            data: json(&entries)?,
        };
        self.call(request, None).await
    }

    #[napi]
    pub async fn glob(
        &self,
        globs: Vec<String>,
        exclude: Option<Vec<String>>,
    ) -> Result<Vec<String>> {
        self.call(DaemonRequest::Glob { globs, exclude }, None)
            .await
    }

    #[napi]
    pub async fn multi_glob(
        &self,
        globs: Vec<String>,
        exclude: Option<Vec<String>>,
    ) -> Result<Vec<Vec<String>>> {
        self.call(DaemonRequest::MultiGlob { globs, exclude }, None)
            .await
    }

    /// `plugins` is JSON.
    #[napi]
    pub async fn glob_plugin_files(&self, plugins: String) -> Result<Vec<Vec<String>>> {
        let request = DaemonRequest::GlobPluginFiles {
            plugins: json(&plugins)?,
        };
        self.call(request, None).await
    }

    /// The file data as JSON.
    #[napi]
    pub async fn get_workspace_context_file_data(&self) -> Result<String> {
        self.call_json(DaemonRequest::GetContextFileData, None)
            .await
    }

    /// The workspace files as JSON.
    #[napi]
    pub async fn get_workspace_files(
        &self,
        project_root_map: HashMap<String, String>,
    ) -> Result<String> {
        self.call_json(
            DaemonRequest::GetNxWorkspaceFiles { project_root_map },
            None,
        )
        .await
    }

    #[napi]
    pub async fn get_files_in_directory(&self, dir: String) -> Result<Vec<String>> {
        self.call(DaemonRequest::GetFilesInDirectory { dir }, None)
            .await
    }

    #[napi]
    pub async fn hash_glob(
        &self,
        globs: Vec<String>,
        exclude: Option<Vec<String>>,
    ) -> Result<String> {
        self.call(DaemonRequest::HashGlob { globs, exclude }, None)
            .await
    }

    #[napi]
    pub async fn hash_multi_glob(&self, glob_groups: Vec<Vec<String>>) -> Result<Vec<String>> {
        self.call(DaemonRequest::HashMultiGlob { glob_groups }, None)
            .await
    }

    #[napi]
    pub async fn get_flaky_tasks(&self, hashes: Vec<String>) -> Result<Vec<String>> {
        self.call(DaemonRequest::GetFlakyTasks { hashes }, None)
            .await
    }

    /// `targets` is JSON.
    #[napi]
    pub async fn get_estimated_task_timings(
        &self,
        targets: String,
    ) -> Result<HashMap<String, f64>> {
        let request = DaemonRequest::GetEstimatedTaskTimings {
            targets: json(&targets)?,
        };
        self.call(request, None).await
    }

    /// `task_runs` is JSON.
    #[napi]
    pub async fn record_task_runs(&self, task_runs: String) -> Result<()> {
        let request = DaemonRequest::RecordTaskRuns {
            task_runs: json(&task_runs)?,
        };
        self.call::<Value>(request, None).await.map(drop)
    }

    /// The changes as JSON.
    #[napi]
    pub async fn get_sync_generator_changes(&self, generators: Vec<String>) -> Result<String> {
        self.call_json(DaemonRequest::GetSyncGeneratorChanges { generators }, None)
            .await
    }

    /// The result as JSON.
    #[napi]
    pub async fn flush_sync_generator_changes_to_disk(
        &self,
        generators: Vec<String>,
    ) -> Result<String> {
        self.call_json(
            DaemonRequest::ClearCachedSyncGeneratorChanges { generators },
            None,
        )
        .await
    }

    #[napi]
    pub async fn get_registered_sync_generators(&self) -> Result<RegisteredSyncGenerators> {
        self.call(DaemonRequest::GetRegisteredSyncGenerators, None)
            .await
    }

    /// The capabilities as JSON.
    #[napi]
    pub async fn get_plugin_capabilities(&self) -> Result<String> {
        self.call_json(DaemonRequest::GetPluginCapabilities, None)
            .await
    }

    /// `request` and the result are JSON.
    #[napi]
    pub async fn select_affected_tasks(
        &self,
        request: String,
        #[napi(ts_arg_type = "(message: string) => void")] on_progress: Option<ProgressCallback>,
    ) -> Result<String> {
        let request = DaemonRequest::SelectAffectedTasks {
            request: json(&request)?,
        };
        self.call_json(request, on_progress).await
    }

    #[napi]
    pub async fn update_workspace_context(
        &self,
        created_files: Vec<String>,
        updated_files: Vec<String>,
        deleted_files: Vec<String>,
    ) -> Result<()> {
        let request = DaemonRequest::UpdateWorkspaceContext {
            created_files,
            updated_files,
            deleted_files,
        };
        self.call::<Value>(request, None).await.map(drop)
    }

    /// `context` and the result are JSON.
    #[napi]
    pub async fn run_pre_tasks_execution(&self, context: String) -> Result<String> {
        let request = DaemonRequest::PreTasksExecution {
            context: json(&context)?,
        };
        self.call_json(request, None).await
    }

    #[napi]
    pub async fn should_run_post_tasks_execution(&self) -> Result<bool> {
        self.call(DaemonRequest::ShouldRunPostTasksExecution, None)
            .await
    }

    /// `context` is JSON.
    #[napi]
    pub async fn run_post_tasks_execution(&self, context: String) -> Result<()> {
        let request = DaemonRequest::PostTasksExecution {
            context: json(&context)?,
        };
        self.call::<Value>(request, None).await.map(drop)
    }

    #[napi]
    pub async fn get_nx_console_status(&self) -> Result<NxConsoleStatusResponse> {
        self.call(DaemonRequest::GetNxConsoleStatus, None).await
    }

    #[napi]
    pub async fn set_nx_console_preference_and_install(
        &self,
        preference: bool,
    ) -> Result<SetNxConsolePreferenceAndInstallResponse> {
        self.call(
            DaemonRequest::SetNxConsolePreferenceAndInstall { preference },
            None,
        )
        .await
    }

    #[napi]
    pub async fn get_configure_ai_agents_status(&self) -> Result<ConfigureAiAgentsStatusResponse> {
        self.call(DaemonRequest::GetConfigureAiAgentsStatus, None)
            .await
    }

    #[napi]
    pub async fn reset_configure_ai_agents_status(
        &self,
    ) -> Result<ResetConfigureAiAgentsStatusResponse> {
        self.call(DaemonRequest::ResetConfigureAiAgentsStatus, None)
            .await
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

impl NativeDaemonClient {
    async fn call<T: serde::de::DeserializeOwned>(
        &self,
        request: DaemonRequest,
        on_progress: Option<ProgressCallback>,
    ) -> Result<T> {
        self.client
            .request(request, on_progress.map(progress_handler))
            .await
            .map_err(to_napi)
    }

    async fn call_json(
        &self,
        request: DaemonRequest,
        on_progress: Option<ProgressCallback>,
    ) -> Result<String> {
        self.client
            .request_json(request, on_progress.map(progress_handler))
            .await
            .map_err(to_napi)
    }
}

fn progress_handler(callback: ProgressCallback) -> ProgressHandler {
    Box::new(move |message: String| {
        callback.call(message, ThreadsafeFunctionCallMode::NonBlocking);
    })
}

fn json(text: &str) -> Result<Value> {
    serde_json::from_str(text).map_err(|e| to_napi(DaemonClientError::Json(e)))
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

/// Printed as the TS client's `console[level]` does: past any log filter, and
/// warnings and errors to stderr so they never mix into a command's output.
fn print_log(level: EmitLogLevel, message: String) {
    if to_stderr(level) {
        eprintln!("{message}");
    } else {
        println!("{message}");
    }
}

fn to_stderr(level: EmitLogLevel) -> bool {
    !matches!(level, EmitLogLevel::Log)
}

fn forward(callback: EventCallback) -> super::subscription::SubscriptionCallback {
    Arc::new(move |event: SubscriptionEvent| {
        callback.call(to_js_event(event), ThreadsafeFunctionCallMode::NonBlocking);
    })
}

/// A data event's frame that does not parse becomes an error event.
fn to_js_event(event: SubscriptionEvent) -> NativeDaemonSubscriptionEvent {
    let (kind, data, code, message) = match event {
        SubscriptionEvent::Data(data) => match String::from_utf8(data) {
            Ok(data) => ("data", Some(data), None, None),
            Err(error) => (
                "error",
                None,
                Some(DaemonErrorCode::DaemonDeserialize),
                Some(error.to_string()),
            ),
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
        DaemonClientError::Daemon(error) => {
            details.detail = Some(error.clone());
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
    fn data_events_carry_the_json_the_daemon_sent() {
        let event = to_js_event(SubscriptionEvent::Data(br#"{"projectGraph":{}}"#.to_vec()));

        assert_eq!(event.kind, "data");
        assert_eq!(event.data.as_deref(), Some(r#"{"projectGraph":{}}"#));
    }

    #[test]
    fn a_data_event_that_is_not_text_becomes_an_error() {
        let event = to_js_event(SubscriptionEvent::Data(vec![0xff, 0x0d]));

        assert_eq!(event.kind, "error");
        assert_eq!(event.code, Some(DaemonErrorCode::DaemonDeserialize));
        assert!(event.data.is_none());
    }

    fn details(error: DaemonClientError) -> DaemonErrorDetails {
        serde_json::from_str(&to_napi(error).reason).unwrap()
    }

    #[test]
    fn error_details_carry_what_the_ts_client_rebuilds_from() {
        let refused = details(DaemonClientError::Connect {
            socket_path: PathBuf::from("/s/d.sock"),
            failure: super::super::error::ConnectFailure::PermissionDenied,
            message: "EACCES".into(),
        });
        assert_eq!(refused.code, DaemonErrorCode::DaemonConnectPermissionDenied);
        assert_eq!(refused.socket_path.as_deref(), Some("/s/d.sock"));
        assert_eq!(refused.detail.as_deref(), Some("EACCES"));

        let unreadable = details(DaemonClientError::Deserialize {
            message: "expected value".into(),
            tail: "{nope".into(),
        });
        assert_eq!(unreadable.tail.as_deref(), Some("{nope"));

        let answered = details(DaemonClientError::Daemon(
            json!({ "name": "DaemonProjectGraphError" }).to_string(),
        ));
        assert_eq!(answered.code, DaemonErrorCode::DaemonError);
        assert_eq!(
            serde_json::from_str::<Value>(answered.detail.as_deref().unwrap()).unwrap(),
            json!({ "name": "DaemonProjectGraphError" })
        );
    }

    #[test]
    fn daemon_warnings_and_errors_print_to_stderr() {
        assert!(!to_stderr(EmitLogLevel::Log));
        assert!(to_stderr(EmitLogLevel::Warn));
        assert!(to_stderr(EmitLogLevel::Error));
    }
}
