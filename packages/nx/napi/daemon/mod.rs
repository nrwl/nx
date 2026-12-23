//! `NativeDaemonClient`, the JS face of the Rust daemon client: one method
//! per daemon request. Arguments are read from napi values, and a reply's
//! frame is decoded straight into JS values on the JS thread
//! (`ipc/to_js.rs`). A failure rejects with an `Error` that carries its
//! `DaemonErrorDetails` as fields; see `daemon/client/native-client.ts`.

use napi::bindgen_prelude::*;
use napi::threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, OnceLock};

use messages::{
    ConfigureAiAgentsStatusResponse, DaemonErrorCode, DaemonErrorDetails, EmitLog,
    NxConsoleStatusResponse, RegisteredSyncGenerators, ResetConfigureAiAgentsStatusResponse,
    SetNxConsolePreferenceAndInstallResponse, SharedTaskEnvs, UltracacheConfigurationVersion,
};
use nx_core::daemon::client::{
    ConnectedHandler, DaemonClient, DaemonClientHooks, DaemonClientOptions, LogHandler,
    ProgressHandler,
};
use nx_core::daemon::error::DaemonClientError;
use nx_core::daemon::graph::hashing_graph;
use nx_core::daemon::launcher::DaemonLauncher;
use nx_core::daemon::messages::DaemonRequest;
use nx_core::daemon::subscription::{SubscriptionCallback, SubscriptionEvent, SubscriptionHandle};
use nx_core::daemon_environment::{daemon_env, daemon_spawn_env};
use nx_core::project_graph::hashing::HashingProjectGraph;
use nx_core::utils::native_experiment::native_experiment_enabled;
use nx_core::utils::socket_path::workspace_data_directory;
use nx_ipc::framing::{describe_tail, deserialize, max_message_size};
use nx_ipc::value::DaemonValue;

use crate::ipc::js::Js;
use crate::ipc::to_js::payload_to_js;
use crate::ipc::value::type_of;
use crate::tasks::types::TaskTarget;
use crate::workspace::outputs_tracking::TaskOutputs;

pub mod log_rotation;
pub mod messages;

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
    /// Starts the Rust daemon instead of the daemon script.
    pub native_daemon: Option<NativeDaemonLaunch>,
}

/// What the `nx` binary needs to run the daemon.
#[napi(object)]
pub struct NativeDaemonLaunch {
    /// The `nx` binary.
    pub binary: String,
    /// The directory to run a copy of `binary` from.
    pub copy_binary_to: Option<String>,
    /// The script Node runs to host what only JS can answer.
    pub js_host_script: String,
    pub workspace_data_directory: String,
    /// Where the workspace database is, shared by the repository's checkouts.
    pub db_directory: String,
    pub cache_directory: Option<String>,
    /// The `package.json` of the nx the workspace has installed. The daemon
    /// stops once its version changes.
    pub installed_nx_package_json: Option<String>,
}

/// What `hashTasks` and `hashTasksUpfront` send.
#[napi(object, object_to_js = false)]
pub struct NativeHashTasksRequest {
    #[napi(ts_type = "any")]
    pub runner_options: Js<DaemonValue>,
    #[napi(ts_type = "Array<Task>")]
    pub tasks: Js<DaemonValue>,
    #[napi(ts_type = "TaskGraph")]
    pub task_graph: Js<DaemonValue>,
    pub task_envs: SharedTaskEnvs,
    pub cwd: String,
    pub collect_inputs: Option<bool>,
    pub ultracache_configurations_version: Option<UltracacheConfigurationVersion>,
}

#[napi(object, object_from_js = false)]
pub struct NativeDaemonSubscriptionEvent {
    /// `data`, `error`, `watcherFailed`, `reconnecting`, `reconnected` or `closed`.
    pub kind: String,
    #[napi(ts_type = "any")]
    pub data: Option<Payload>,
    pub code: Option<DaemonErrorCode>,
    pub message: Option<String>,
}

/// Held weakly: the client lives for the whole process and must not keep it
/// alive.
type Weak<T, R> = ThreadsafeFunction<T, R, T, Status, false, true>;
type ConnectedCallback = Weak<Option<u32>, Unknown<'static>>;
type LogCallback = Weak<EmitLog, Unknown<'static>>;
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

impl NativeDaemonClient {
    /// The Rust client, for the native task orchestrator's hashing
    pub(crate) fn client(&self) -> DaemonClient {
        self.client.clone()
    }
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
        #[napi(ts_arg_type = "(log: EmitLog) => void")] on_log: Option<LogCallback>,
    ) -> Result<Self> {
        let env: HashMap<String, String> = std::env::vars_os()
            .filter_map(|(key, value)| Some((key.into_string().ok()?, value.into_string().ok()?)))
            .collect();
        let hooks = DaemonClientHooks {
            spawn_env: Some(daemon_spawn_env(&env)),
            client_env: Some(daemon_env(&env)),
            // JS prints these, as the TS client does, so whatever patches the
            // console or stdout (the TUI) sees them.
            on_log: on_log.map(|callback| {
                Arc::new(move |level, message| {
                    callback.call(
                        EmitLog::new(level, message),
                        ThreadsafeFunctionCallMode::NonBlocking,
                    );
                }) as LogHandler
            }),
            on_connected: on_connected.map(|callback| {
                Arc::new(move |pid: Option<u32>| {
                    callback.call(pid, ThreadsafeFunctionCallMode::NonBlocking);
                }) as ConnectedHandler
            }),
        };
        Ok(Self {
            client: DaemonClient::new(client_options(options)?, hooks),
        })
    }

    #[napi(ts_return_type = "Promise<void>")]
    pub async fn request_shutdown(&self) -> Result<Reply<()>> {
        self.call_value(DaemonRequest::RequestShutdown, None)
            .await
            .map(|reply| reply.map(drop))
    }

    /// `handle` keeps the graph in Rust for `projectGraphForHashing`.
    #[napi(
        ts_return_type = "Promise<{ projectGraph: import('../config/project-graph').ProjectGraph; sourceMaps: import('../project-graph/utils/project-configuration/source-maps').ConfigurationSourceMaps; handle: ExternalObject<DaemonProjectGraph> }>"
    )]
    pub async fn get_project_graph_and_source_maps(
        &self,
        #[napi(ts_arg_type = "(message: string) => void")] on_progress: Option<ProgressCallback>,
    ) -> Result<Reply<GraphReply>> {
        let reply = self
            .call_value(DaemonRequest::RequestProjectGraph, on_progress)
            .await?;
        Ok(reply.map(|Payload(graph)| GraphReply(Arc::new(graph))))
    }

    #[napi(ts_return_type = "Promise<Array<import('../hasher/task-hasher').Hash>>")]
    pub async fn hash_tasks(&self, request: NativeHashTasksRequest) -> Result<Reply<Payload>> {
        let request = DaemonRequest::HashTasks {
            runner_options: request.runner_options.0,
            task_envs: request.task_envs.into(),
            tasks: request.tasks.0,
            task_graph: request.task_graph.0,
            cwd: request.cwd,
            collect_inputs: request.collect_inputs,
            ultracache_configurations_version: request
                .ultracache_configurations_version
                .map(Into::into),
        };
        self.call_value(request, None).await
    }

    #[napi(ts_return_type = "Promise<Record<string, import('../hasher/task-hasher').Hash>>")]
    pub async fn hash_tasks_upfront(
        &self,
        request: NativeHashTasksRequest,
    ) -> Result<Reply<Payload>> {
        let request = DaemonRequest::HashTasksUpfront {
            runner_options: request.runner_options.0,
            task_envs: request.task_envs.into(),
            tasks: request.tasks.0,
            task_graph: request.task_graph.0,
            cwd: request.cwd,
            collect_inputs: request.collect_inputs,
            ultracache_configurations_version: request
                .ultracache_configurations_version
                .map(Into::into),
        };
        self.call_value(request, None).await
    }

    #[napi(ts_return_type = "Promise<any>")]
    pub async fn process_in_background(
        &self,
        require_path: String,
        #[napi(ts_arg_type = "any")] data: Omittable,
    ) -> Result<Reply<Payload>> {
        self.call_value(
            DaemonRequest::ProcessInBackground {
                require_path,
                data: data.0,
            },
            None,
        )
        .await
    }

    #[napi(ts_return_type = "Promise<void>")]
    pub async fn record_outputs_hash_batch(&self, entries: Vec<TaskOutputs>) -> Result<Reply<()>> {
        self.call_value(
            DaemonRequest::RecordOutputsHashBatch {
                data: entries.into_iter().map(Into::into).collect(),
            },
            None,
        )
        .await
        .map(|reply| reply.map(drop))
    }

    #[napi(ts_return_type = "Promise<Array<boolean>>")]
    pub async fn outputs_hashes_match_batch(
        &self,
        entries: Vec<TaskOutputs>,
    ) -> Result<Reply<Payload>> {
        self.call_value(
            DaemonRequest::OutputsHashesMatchBatch {
                data: entries.into_iter().map(Into::into).collect(),
            },
            None,
        )
        .await
    }

    #[napi(ts_return_type = "Promise<Array<string>>")]
    pub async fn glob(
        &self,
        globs: Vec<String>,
        exclude: Option<Vec<String>>,
    ) -> Result<Reply<Payload>> {
        self.call_value(DaemonRequest::Glob { globs, exclude }, None)
            .await
    }

    #[napi(ts_return_type = "Promise<Array<Array<string>>>")]
    pub async fn multi_glob(
        &self,
        globs: Vec<String>,
        exclude: Option<Vec<String>>,
    ) -> Result<Reply<Payload>> {
        self.call_value(DaemonRequest::MultiGlob { globs, exclude }, None)
            .await
    }

    #[napi(ts_return_type = "Promise<Array<Array<string>>>")]
    pub async fn glob_plugin_files(
        &self,
        #[napi(ts_arg_type = "Array<PluginGlobs>")] plugins: Js<DaemonValue>,
    ) -> Result<Reply<Payload>> {
        self.call_value(DaemonRequest::GlobPluginFiles { plugins: plugins.0 }, None)
            .await
    }

    #[napi(ts_return_type = "Promise<Array<import('../config/project-graph').FileData>>")]
    pub async fn get_workspace_context_file_data(&self) -> Result<Reply<Payload>> {
        self.call_value(DaemonRequest::GetContextFileData, None)
            .await
    }

    #[napi(ts_return_type = "Promise<NxWorkspaceFiles>")]
    pub async fn get_workspace_files(
        &self,
        project_root_map: HashMap<String, String>,
    ) -> Result<Reply<Payload>> {
        self.call_value(
            DaemonRequest::GetNxWorkspaceFiles { project_root_map },
            None,
        )
        .await
    }

    #[napi(ts_return_type = "Promise<Array<string>>")]
    pub async fn get_files_in_directory(&self, dir: String) -> Result<Reply<Payload>> {
        self.call_value(DaemonRequest::GetFilesInDirectory { dir }, None)
            .await
    }

    #[napi(ts_return_type = "Promise<Array<string>>")]
    pub async fn expand_files_input(
        &self,
        globs: Vec<String>,
        project_roots: Vec<String>,
    ) -> Result<Reply<Payload>> {
        self.call_value(
            DaemonRequest::ExpandFilesInput {
                globs,
                project_roots,
            },
            None,
        )
        .await
    }

    #[napi(ts_return_type = "Promise<string>")]
    pub async fn hash_glob(
        &self,
        globs: Vec<String>,
        exclude: Option<Vec<String>>,
    ) -> Result<Reply<String>> {
        self.call(DaemonRequest::HashGlob { globs, exclude }, None)
            .await
    }

    #[napi(ts_return_type = "Promise<Array<string>>")]
    pub async fn hash_multi_glob(&self, glob_groups: Vec<Vec<String>>) -> Result<Reply<Payload>> {
        self.call_value(DaemonRequest::HashMultiGlob { glob_groups }, None)
            .await
    }

    #[napi(ts_return_type = "Promise<Array<string>>")]
    pub async fn get_flaky_tasks(&self, hashes: Vec<String>) -> Result<Reply<Payload>> {
        self.call_value(DaemonRequest::GetFlakyTasks { hashes }, None)
            .await
    }

    #[napi(ts_return_type = "Promise<Record<string, number>>")]
    pub async fn get_estimated_task_timings(
        &self,
        targets: Vec<TaskTarget>,
    ) -> Result<Reply<Payload>> {
        self.call_value(
            DaemonRequest::GetEstimatedTaskTimings {
                targets: targets.into_iter().map(Into::into).collect(),
            },
            None,
        )
        .await
    }

    #[napi(ts_return_type = "Promise<void>")]
    pub async fn record_task_runs(
        &self,
        #[napi(ts_arg_type = "Array<TaskRun>")] task_runs: Js<DaemonValue>,
    ) -> Result<Reply<()>> {
        self.call_value(
            DaemonRequest::RecordTaskRuns {
                task_runs: task_runs.0,
            },
            None,
        )
        .await
        .map(|reply| reply.map(drop))
    }

    #[napi(
        ts_return_type = "Promise<Array<import('../utils/sync-generators').SyncGeneratorRunResult>>"
    )]
    pub async fn get_sync_generator_changes(
        &self,
        generators: Vec<String>,
    ) -> Result<Reply<Payload>> {
        self.call_value(DaemonRequest::GetSyncGeneratorChanges { generators }, None)
            .await
    }

    #[napi(
        ts_return_type = "Promise<import('../utils/sync-generators').FlushSyncGeneratorChangesResult>"
    )]
    pub async fn flush_sync_generator_changes_to_disk(
        &self,
        generators: Vec<String>,
    ) -> Result<Reply<Payload>> {
        self.call_value(
            DaemonRequest::ClearCachedSyncGeneratorChanges { generators },
            None,
        )
        .await
    }

    #[napi(ts_return_type = "Promise<RegisteredSyncGenerators>")]
    pub async fn get_registered_sync_generators(&self) -> Result<Reply<RegisteredSyncGenerators>> {
        self.call(DaemonRequest::GetRegisteredSyncGenerators, None)
            .await
    }

    #[napi(
        ts_return_type = "Promise<Array<import('../project-graph/plugins/nx-plugin-capabilities').NxPluginCapabilities>>"
    )]
    pub async fn get_plugin_capabilities(&self) -> Result<Reply<Payload>> {
        self.call_value(DaemonRequest::GetPluginCapabilities, None)
            .await
    }

    #[napi(ts_return_type = "Promise<SelectAffectedTasksResponse>")]
    pub async fn select_affected_tasks(
        &self,
        #[napi(
            ts_arg_type = "import('../project-graph/affected/affected-tasks').AffectedTasksRequest"
        )]
        request: Js<DaemonValue>,
        #[napi(ts_arg_type = "(message: string) => void")] on_progress: Option<ProgressCallback>,
    ) -> Result<Reply<Payload>> {
        self.call_value(
            DaemonRequest::SelectAffectedTasks { request: request.0 },
            on_progress,
        )
        .await
    }

    #[napi(ts_return_type = "Promise<void>")]
    pub async fn update_workspace_context(
        &self,
        created_files: Vec<String>,
        updated_files: Vec<String>,
        deleted_files: Vec<String>,
    ) -> Result<Reply<()>> {
        let request = DaemonRequest::UpdateWorkspaceContext {
            created_files,
            updated_files,
            deleted_files,
        };
        self.call_value(request, None)
            .await
            .map(|reply| reply.map(drop))
    }

    #[napi(ts_return_type = "Promise<Array<NodeJS.ProcessEnv>>")]
    pub async fn run_pre_tasks_execution(
        &self,
        #[napi(ts_arg_type = "import('../project-graph/plugins').PreTasksExecutionContext")]
        context: Js<DaemonValue>,
    ) -> Result<Reply<Payload>> {
        self.call_value(
            DaemonRequest::PreTasksExecution { context: context.0 },
            None,
        )
        .await
    }

    #[napi(ts_return_type = "Promise<boolean>")]
    pub async fn should_run_post_tasks_execution(&self) -> Result<Reply<bool>> {
        self.call(DaemonRequest::ShouldRunPostTasksExecution, None)
            .await
    }

    #[napi(ts_return_type = "Promise<void>")]
    pub async fn run_post_tasks_execution(
        &self,
        #[napi(
            ts_arg_type = "import('../project-graph/plugins/task-results-stub').MaybeStubbedPostTasksExecutionContext"
        )]
        context: Js<DaemonValue>,
    ) -> Result<Reply<()>> {
        self.call_value(
            DaemonRequest::PostTasksExecution { context: context.0 },
            None,
        )
        .await
        .map(|reply| reply.map(drop))
    }

    #[napi(ts_return_type = "Promise<NxConsoleStatusResponse>")]
    pub async fn get_nx_console_status(&self) -> Result<Reply<NxConsoleStatusResponse>> {
        self.call(DaemonRequest::GetNxConsoleStatus, None).await
    }

    #[napi(ts_return_type = "Promise<SetNxConsolePreferenceAndInstallResponse>")]
    pub async fn set_nx_console_preference_and_install(
        &self,
        preference: bool,
    ) -> Result<Reply<SetNxConsolePreferenceAndInstallResponse>> {
        self.call(
            DaemonRequest::SetNxConsolePreferenceAndInstall { preference },
            None,
        )
        .await
    }

    #[napi(ts_return_type = "Promise<ConfigureAiAgentsStatusResponse>")]
    pub async fn get_configure_ai_agents_status(
        &self,
    ) -> Result<Reply<ConfigureAiAgentsStatusResponse>> {
        self.call(DaemonRequest::GetConfigureAiAgentsStatus, None)
            .await
    }

    #[napi(ts_return_type = "Promise<ResetConfigureAiAgentsStatusResponse>")]
    pub async fn reset_configure_ai_agents_status(
        &self,
    ) -> Result<Reply<ResetConfigureAiAgentsStatusResponse>> {
        self.call(DaemonRequest::ResetConfigureAiAgentsStatus, None)
            .await
    }

    #[napi(ts_return_type = "Promise<boolean>")]
    pub async fn is_server_available(&self) -> Result<Reply<bool>> {
        Ok(Reply(self.client.is_server_available().await))
    }

    #[napi(ts_return_type = "Promise<number>")]
    pub async fn start_in_background(&self) -> Result<Reply<u32>> {
        Ok(Reply(self.client.start_in_background().await))
    }

    #[napi(ts_return_type = "void")]
    pub fn stop(&self) -> Reply<()> {
        Reply(self.client.stop())
    }

    #[napi]
    pub async fn reset(&self) {
        self.client.reset().await;
    }

    /// Resolves once the daemon acknowledges the registration.
    #[napi(ts_return_type = "Promise<NativeDaemonSubscription>")]
    pub async fn register_file_watcher(
        &self,
        #[napi(ts_arg_type = "FileWatcherConfig")] config: Js<DaemonValue>,
        #[napi(ts_arg_type = "(event: NativeDaemonSubscriptionEvent) => void")]
        callback: EventCallback,
        #[napi(ts_arg_type = "(message: string) => void")] on_progress: Option<ProgressCallback>,
    ) -> Result<Reply<NativeDaemonSubscription>> {
        let config = match config.0.deserialize_into() {
            Ok(config) => config,
            Err(e) => return Ok(Reply(Err(DaemonClientError::Json(e)))),
        };
        let handle = self
            .client
            .register_file_watcher(
                config,
                forward(callback, self.client.max_message_size()),
                on_progress.map(progress_handler),
            )
            .await;
        Ok(Reply(handle).map(|handle| NativeDaemonSubscription { handle }))
    }

    #[napi(ts_return_type = "Promise<NativeDaemonSubscription>")]
    pub async fn register_project_graph_listener(
        &self,
        #[napi(ts_arg_type = "(event: NativeDaemonSubscriptionEvent) => void")]
        callback: EventCallback,
    ) -> Result<Reply<NativeDaemonSubscription>> {
        let handle = self
            .client
            .register_project_graph_listener(forward(callback, self.client.max_message_size()))
            .await;
        Ok(Reply(handle).map(|handle| NativeDaemonSubscription { handle }))
    }
}

impl NativeDaemonClient {
    /// A response JS reads, left as the daemon wrote it until it is
    /// converted on the JS thread.
    async fn call_value(
        &self,
        request: DaemonRequest,
        on_progress: Option<ProgressCallback>,
    ) -> Result<Reply<Payload>> {
        Ok(Reply(
            self.client
                .request_raw(request, on_progress.map(progress_handler))
                .await,
        )
        .map(Payload))
    }

    async fn call<T: serde::de::DeserializeOwned>(
        &self,
        request: DaemonRequest,
        on_progress: Option<ProgressCallback>,
    ) -> Result<Reply<T>> {
        Ok(Reply(
            self.client
                .request(request, on_progress.map(progress_handler))
                .await,
        ))
    }
}

/// What a call settles with. It is converted on the JS thread, so a failure
/// rejects with an `Error` that carries its `DaemonErrorDetails` as fields.
pub struct Reply<T>(std::result::Result<T, DaemonClientError>);

impl<T> Reply<T> {
    fn map<U>(self, f: impl FnOnce(T) -> U) -> Reply<U> {
        Reply(self.0.map(f))
    }
}

/// A value, or `None` for `undefined`, which JSON leaves out of a request
/// where napi's `Option` would also take `null`.
pub struct Omittable(Option<DaemonValue>);

impl TypeName for Omittable {
    fn type_name() -> &'static str {
        "DaemonValue"
    }

    fn value_type() -> ValueType {
        ValueType::Unknown
    }
}

impl ValidateNapiValue for Omittable {
    unsafe fn validate(_env: sys::napi_env, _napi_val: sys::napi_value) -> Result<sys::napi_value> {
        Ok(std::ptr::null_mut())
    }
}

impl FromNapiValue for Omittable {
    unsafe fn from_napi_value(env: sys::napi_env, napi_val: sys::napi_value) -> Result<Self> {
        if unsafe { type_of(env, napi_val)? } == sys::ValueType::napi_undefined {
            return Ok(Self(None));
        }
        unsafe { Js::<DaemonValue>::from_napi_value(env, napi_val) }
            .map(|value| Self(Some(value.0)))
    }
}

impl<T> TypeName for Reply<T> {
    fn type_name() -> &'static str {
        "Reply"
    }

    fn value_type() -> ValueType {
        ValueType::Unknown
    }
}

impl<T: ToNapiValue> ToNapiValue for Reply<T> {
    unsafe fn to_napi_value(env: napi::sys::napi_env, val: Self) -> Result<napi::sys::napi_value> {
        match val.0 {
            Ok(value) => unsafe { T::to_napi_value(env, value) },
            Err(error) => Err(unsafe { js_error(env, error_details(error))? }),
        }
    }
}

/// What a failed call rejects with.
pub(crate) fn rejection(env: &Env, error: DaemonClientError) -> napi::Error {
    unsafe { js_error(env.raw(), error_details(error)) }.unwrap_or_else(|e| e)
}

/// What JS rebuilds the TS client's error from.
fn error_details(error: DaemonClientError) -> DaemonErrorDetails {
    let mut details = DaemonErrorDetails {
        code: error.code().into(),
        message: error.to_string(),
        socket_path: None,
        detail: None,
        tail: None,
        daemon_error: None,
    };
    match error {
        DaemonClientError::Connect {
            socket_path,
            message,
            ..
        } => {
            details.socket_path = Some(socket_path.to_string_lossy().into_owned());
            details.detail = Some(message);
        }
        DaemonClientError::Deserialize { tail, .. } => details.tail = Some(tail),
        DaemonClientError::Daemon(error) => {
            details.daemon_error = serde_json::from_str(&error).ok();
        }
        _ => {}
    }
    details
}

/// An `Error` with the details as fields, wrapped so napi rejects with it.
unsafe fn js_error(env: napi::sys::napi_env, details: DaemonErrorDetails) -> Result<napi::Error> {
    use napi::sys;
    let code = unsafe { DaemonErrorCode::to_napi_value(env, details.code)? };
    let message = unsafe { String::to_napi_value(env, details.message)? };
    let mut error = std::ptr::null_mut();
    check_status!(unsafe { sys::napi_create_error(env, code, message, &mut error) })?;
    let fields = [
        (c"socketPath", details.socket_path.map(DaemonValue::String)),
        (c"detail", details.detail.map(DaemonValue::String)),
        (c"tail", details.tail.map(DaemonValue::String)),
        (c"daemonError", details.daemon_error),
    ];
    for (name, value) in fields {
        if let Some(value) = value {
            let value = unsafe { Js(value).to_napi_value_inner(env)? };
            check_status!(unsafe {
                sys::napi_set_named_property(env, error, name.as_ptr(), value)
            })?;
        }
    }
    Ok(napi::Error::from(unsafe {
        Unknown::from_napi_value(env, error)?
    }))
}

fn progress_handler(callback: ProgressCallback) -> ProgressHandler {
    Box::new(move |message: String| {
        callback.call(message, ThreadsafeFunctionCallMode::NonBlocking);
    })
}

/// `{ projectGraph, sourceMaps }` the daemon sent, held in Rust.
pub struct DaemonProjectGraph {
    bytes: Arc<Vec<u8>>,
    /// The hasher's graph, built once
    hashing: Arc<OnceLock<std::result::Result<Arc<HashingProjectGraph>, String>>>,
}

/// The graph reply: its value, and a `handle` to the same graph in Rust.
pub struct GraphReply(Arc<Vec<u8>>);

impl TypeName for GraphReply {
    fn type_name() -> &'static str {
        "GraphReply"
    }

    fn value_type() -> ValueType {
        ValueType::Object
    }
}

impl ToNapiValue for GraphReply {
    unsafe fn to_napi_value(env: napi::sys::napi_env, val: Self) -> Result<napi::sys::napi_value> {
        let object = unsafe { payload_to_js_or_error(env, &val.0)? };
        let handle = unsafe {
            External::to_napi_value(
                env,
                External::new(DaemonProjectGraph {
                    bytes: val.0,
                    hashing: Default::default(),
                }),
            )?
        };
        check_status!(unsafe {
            napi::sys::napi_set_named_property(env, object, c"handle".as_ptr(), handle)
        })?;
        Ok(object)
    }
}

/// A MessagePack payload, converted to JS on the JS thread.
pub struct Payload(Vec<u8>);

impl TypeName for Payload {
    fn type_name() -> &'static str {
        "Payload"
    }

    fn value_type() -> ValueType {
        ValueType::Unknown
    }
}

impl ToNapiValue for Payload {
    unsafe fn to_napi_value(env: napi::sys::napi_env, val: Self) -> Result<napi::sys::napi_value> {
        unsafe { payload_to_js_or_error(env, &val.0) }
    }
}

/// A payload that does not decode rejects as `DAEMON_DESERIALIZE`.
unsafe fn payload_to_js_or_error(
    env: napi::sys::napi_env,
    payload: &[u8],
) -> Result<napi::sys::napi_value> {
    let to_js = nx_core::profiler::start();
    let converted = unsafe { payload_to_js(env, payload) };
    if to_js.is_some() {
        nx_core::profiler::record(
            &format!(
                "native daemon client: convert {} bytes to JS",
                payload.len()
            ),
            to_js,
        );
    }
    match converted {
        Ok(value) => Ok(value),
        Err(error) => Err(unsafe {
            js_error(
                env,
                error_details(DaemonClientError::Deserialize {
                    message: error.reason.clone(),
                    tail: describe_tail(payload),
                }),
            )?
        }),
    }
}

/// The hasher's graph, built from a graph the native client received instead
/// of copied from JS. `executorProjects` maps each local `@nx/*` executor
/// package to the project it loads from.
#[napi]
pub fn project_graph_for_hashing(
    graph: &External<DaemonProjectGraph>,
    executor_projects: HashMap<String, String>,
) -> Result<External<Arc<HashingProjectGraph>>> {
    // A sync call, so the environment is read on the JS thread.
    let max_message_size = max_message_size();
    graph
        .hashing
        .get_or_init(|| build_hashing_graph(&graph.bytes, max_message_size, &executor_projects))
        .clone()
        .map(External::new)
        .map_err(napi::Error::from_reason)
}

/// Starts building the hasher's graph off the JS thread, for
/// `project_graph_for_hashing` to take or wait on.
#[napi]
pub fn prepare_project_graph_for_hashing(
    graph: &External<DaemonProjectGraph>,
    executor_projects: HashMap<String, String>,
) {
    let (bytes, hashing) = (Arc::clone(&graph.bytes), Arc::clone(&graph.hashing));
    let max_message_size = max_message_size();
    std::thread::spawn(move || {
        hashing.get_or_init(|| build_hashing_graph(&bytes, max_message_size, &executor_projects));
    });
}

fn build_hashing_graph(
    bytes: &[u8],
    max_message_size: Option<u64>,
    executor_projects: &HashMap<String, String>,
) -> std::result::Result<Arc<HashingProjectGraph>, String> {
    let response: DaemonValue = deserialize(bytes, max_message_size).map_err(|e| e.to_string())?;
    let project_graph = response
        .get("projectGraph")
        .ok_or("The daemon sent no projectGraph")?;
    hashing_graph(project_graph, executor_projects).map(Arc::new)
}

/// Options built from what JS passes: Node runs the daemon script from the
/// workspace root, logging to `<daemon dir>/daemon.log`. Read on the JS
/// thread, so reading this process's environment here is safe.
fn client_options(options: NativeDaemonClientOptions) -> Result<DaemonClientOptions> {
    let daemon_dir = workspace_data_directory(&options.workspace_root, None).join("d");
    let node = std::env::current_exe()?;
    let mut copy_to = None;
    let (program, args) = match options.native_daemon {
        Some(native) => {
            copy_to = native.copy_binary_to.map(PathBuf::from);
            let mut args = vec![
                nx_core::daemon::server::COMMAND.to_string(),
                "--workspace-root".into(),
                options.workspace_root.clone(),
                "--workspace-data-directory".into(),
                native.workspace_data_directory,
                "--db-directory".into(),
                native.db_directory,
                "--nx-version".into(),
                options.nx_version.clone(),
                "--node".into(),
                node.display().to_string(),
                "--js-host".into(),
                native.js_host_script,
            ];
            if let Some(cache_directory) = native.cache_directory {
                args.extend(["--cache-directory".into(), cache_directory]);
            }
            if let Some(package_json) = native.installed_nx_package_json {
                args.extend(["--installed-nx-package-json".into(), package_json]);
            }
            args.push("--".into());
            args.extend(options.node_args);
            (PathBuf::from(native.binary), args)
        }
        None => (
            node,
            options
                .node_args
                .into_iter()
                .chain([options.daemon_script])
                .collect(),
        ),
    };
    let launcher = DaemonLauncher {
        program,
        copy_to,
        args,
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
        max_message_size: max_message_size(),
    })
}

/// Hands subscription events to JS on its thread.
fn forward(callback: EventCallback, max_message_size: Option<u64>) -> SubscriptionCallback {
    Arc::new(move |event: SubscriptionEvent| {
        callback.call(
            to_js_event(event, max_message_size),
            ThreadsafeFunctionCallMode::NonBlocking,
        );
    })
}

/// A data event's frame that does not parse becomes an error event.
fn to_js_event(
    event: SubscriptionEvent,
    max_message_size: Option<u64>,
) -> NativeDaemonSubscriptionEvent {
    let (kind, data, code, message) = match event {
        // Checked here, off the JS thread, so its conversion there cannot fail.
        SubscriptionEvent::Data(data) => {
            match deserialize::<serde::de::IgnoredAny>(&data, max_message_size) {
                Ok(_) => ("data", Some(Payload(data)), None, None),
                Err(error) => (
                    "error",
                    None,
                    Some(DaemonErrorCode::DaemonDeserialize),
                    Some(error.to_string()),
                ),
            }
        }
        SubscriptionEvent::Error { code, message } => {
            ("error", None, Some(code.into()), Some(message))
        }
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
            native_daemon: None,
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
    fn starts_the_native_daemon_binary_with_the_js_host() {
        let options = client_options(NativeDaemonClientOptions {
            native_daemon: Some(NativeDaemonLaunch {
                binary: "/nx/native/nx".into(),
                copy_binary_to: Some("/tmp/native-cache".into()),
                js_host_script: "/nx/daemon/server/js-host/start.js".into(),
                workspace_data_directory: "/repo/.nx/workspace-data".into(),
                db_directory: "/home/.nx/repo/workspace-data".into(),
                cache_directory: Some("/repo/.nx/cache".into()),
                installed_nx_package_json: None,
            }),
            ..options(false)
        })
        .unwrap();
        let launcher = options.launcher.unwrap();
        let node = std::env::current_exe().unwrap().display().to_string();

        assert_eq!(launcher.program, PathBuf::from("/nx/native/nx"));
        assert_eq!(launcher.copy_to, Some("/tmp/native-cache".into()));
        assert_eq!(
            launcher.args,
            [
                "_daemon",
                "--workspace-root",
                "/repo",
                "--workspace-data-directory",
                "/repo/.nx/workspace-data",
                "--db-directory",
                "/home/.nx/repo/workspace-data",
                "--nx-version",
                "1.0.0",
                "--node",
                &node,
                "--js-host",
                "/nx/daemon/server/js-host/start.js",
                "--cache-directory",
                "/repo/.nx/cache",
                "--",
                "--conditions",
                "dev",
            ]
        );
    }

    #[test]
    fn a_plugin_worker_gets_no_launcher() {
        assert!(client_options(options(true)).unwrap().launcher.is_none());
    }

    #[test]
    fn data_events_carry_what_the_daemon_sent() {
        let event = to_js_event(
            SubscriptionEvent::Data(br#"{"projectGraph":{}}"#.to_vec()),
            None,
        );

        assert_eq!(event.kind, "data");
        assert_eq!(event.data.unwrap().0, br#"{"projectGraph":{}}"#);
    }

    #[test]
    fn a_data_event_that_does_not_decode_becomes_an_error() {
        let event = to_js_event(
            SubscriptionEvent::Data(br#"{"projectGraph":"#.to_vec()),
            None,
        );

        assert_eq!(event.kind, "error");
        assert_eq!(event.code, Some(DaemonErrorCode::DaemonDeserialize));
        assert!(event.data.is_none());
    }

    #[test]
    fn error_details_carry_what_the_ts_client_rebuilds_from() {
        let refused = error_details(DaemonClientError::Connect {
            socket_path: PathBuf::from("/s/d.sock"),
            failure: nx_core::daemon::error::ConnectFailure::PermissionDenied,
            message: "EACCES".into(),
        });
        assert_eq!(refused.code, DaemonErrorCode::DaemonConnectPermissionDenied);
        assert_eq!(refused.socket_path.as_deref(), Some("/s/d.sock"));
        assert_eq!(refused.detail.as_deref(), Some("EACCES"));

        let unreadable = error_details(DaemonClientError::Deserialize {
            message: "expected value".into(),
            tail: "{nope".into(),
        });
        assert_eq!(unreadable.tail.as_deref(), Some("{nope"));

        let answered = error_details(DaemonClientError::Daemon(
            json!({ "name": "DaemonProjectGraphError" }).to_string(),
        ));
        assert_eq!(answered.code, DaemonErrorCode::DaemonError);
        assert_eq!(
            answered
                .daemon_error
                .unwrap()
                .get("name")
                .and_then(DaemonValue::as_str),
            Some("DaemonProjectGraphError")
        );
    }
}
