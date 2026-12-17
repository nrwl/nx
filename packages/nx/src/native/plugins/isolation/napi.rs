//! `NativeIsolatedPluginClient`, the JS face of the Rust plugin client: one method
//! per worker request. Contexts and results cross as their `native/models`
//! types. A hook or `load` whose plugin threw rejects with the error value
//! the worker sent; anything else the client cannot do rejects with an `Error`
//! carrying a `IsolatedPluginClientErrorCode`.

use napi::bindgen_prelude::*;
use napi::threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode};
use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use super::client::{
    IsolatedPluginClient, IsolatedPluginClientHooks, IsolatedPluginClientOptions, LogHandler,
    MESSAGE_TIMEOUT, NO_TIMEOUT, OutputHandler, OutputStream, SpawnedHandler, WorkerTemplate,
};
use super::error::{Failure, IsolatedPluginClientError, IsolatedPluginClientErrorCode};
use super::lifecycle::{PluginHook, PluginPhase};
use super::messages::{
    CreateNodesResults, MaybeStubbedPostTasksExecutionContext, PluginWorkerLoadResult,
};
use crate::native::ipc::framing::max_message_size;
use crate::native::ipc::js::Js;
use crate::native::ipc::value::DaemonValue;
use crate::native::models::nx_json::PluginConfiguration;
use crate::native::models::plugins::{
    CreateDependenciesContext, CreateMetadataContext, CreateNodesContext, PreTasksExecutionContext,
    ProjectsMetadata, RawProjectGraphDependency,
};
use crate::native::models::project_graph::ProjectGraph;
use crate::native::utils::socket_path::plugin_socket_path;
use indexmap::IndexMap;

// Long enough to bridge two hook calls of one command, such as resolving a
// local plugin and then building the graph.
const SHUTDOWN_GRACE: Duration = Duration::from_secs(1);

#[napi(object, object_to_js = false)]
pub struct PluginHookCallOptions {
    /// Run the hook as a phase session of its own, for when the phase's other
    /// hooks will not follow.
    pub standalone: Option<bool>,
}

#[napi(object, object_to_js = false)]
pub struct NativeIsolatedPluginClientOptions {
    #[napi(ts_type = "import('../config/nx-json').PluginConfiguration")]
    pub plugin: Js<PluginConfiguration>,
    /// The resolved plugin name, until the worker reports its own.
    pub name: String,
    pub root: String,
    pub plugin_path: String,
    #[napi(js_name = "shouldRegisterTSTranspiler")]
    pub should_register_ts_transpiler: bool,
    pub workspace_root: String,
    pub worker: PluginWorkerTemplate,
}

/// How to start a worker. The client puts each worker's socket path into
/// `args` at `socketArg`.
#[napi(object, object_to_js = false)]
pub struct PluginWorkerTemplate {
    pub program: String,
    pub args: Vec<String>,
    pub socket_arg: u32,
    pub cwd: String,
    /// What the first worker inherits, until `setWorkerEnv` replaces it.
    pub env: HashMap<String, String>,
}

#[napi(object, object_from_js = false)]
pub struct PluginWorkerLog {
    /// `log`, `warn` or `error`.
    pub level: String,
    pub message: String,
}

#[napi(object, object_from_js = false)]
pub struct PluginWorkerOutput {
    /// `stdout` or `stderr`.
    pub stream: String,
    pub chunk: Buffer,
}

/// Held weakly: a worker's callbacks must not keep the client process alive.
type Weak<T> = ThreadsafeFunction<T, Unknown<'static>, T, Status, false, true>;

#[napi]
pub struct NativeIsolatedPluginClient {
    client: IsolatedPluginClient,
}

#[napi]
impl NativeIsolatedPluginClient {
    /// The environment is read here, on the JS thread.
    #[napi(constructor)]
    pub fn new(
        mut options: NativeIsolatedPluginClientOptions,
        #[napi(ts_arg_type = "(log: PluginWorkerLog) => void")] on_log: Option<
            Weak<PluginWorkerLog>,
        >,
        #[napi(ts_arg_type = "(output: PluginWorkerOutput) => void")] on_output: Option<
            Weak<PluginWorkerOutput>,
        >,
        #[napi(ts_arg_type = "(pid: number) => void")] on_spawned: Option<Weak<u32>>,
    ) -> Self {
        let spawn_env = std::mem::take(&mut options.worker.env);
        let no_timeouts = env_is_true("NX_PLUGIN_NO_TIMEOUTS");
        let hooks = IsolatedPluginClientHooks {
            on_log: on_log.map(|callback| {
                Arc::new(move |level, message| {
                    let level: &str = match level {
                        crate::native::daemon::messages::EmitLogLevel::Log => "log",
                        crate::native::daemon::messages::EmitLogLevel::Warn => "warn",
                        crate::native::daemon::messages::EmitLogLevel::Error => "error",
                    };
                    callback.call(
                        PluginWorkerLog {
                            level: level.into(),
                            message,
                        },
                        ThreadsafeFunctionCallMode::NonBlocking,
                    );
                }) as LogHandler
            }),
            on_output: on_output.map(|callback| {
                Arc::new(move |stream, chunk: Vec<u8>| {
                    let stream = match stream {
                        OutputStream::Stdout => "stdout",
                        OutputStream::Stderr => "stderr",
                    };
                    callback.call(
                        PluginWorkerOutput {
                            stream: stream.into(),
                            chunk: chunk.into(),
                        },
                        ThreadsafeFunctionCallMode::NonBlocking,
                    );
                }) as OutputHandler
            }),
            on_spawned: on_spawned.map(|callback| {
                Arc::new(move |pid| {
                    callback.call(pid, ThreadsafeFunctionCallMode::NonBlocking);
                }) as SpawnedHandler
            }),
        };
        let worker = WorkerTemplate {
            program: options.worker.program,
            args: options.worker.args,
            socket_arg: options.worker.socket_arg as usize,
            cwd: options.worker.cwd.into(),
        };
        let workspace_root = options.workspace_root.clone();
        let options = IsolatedPluginClientOptions {
            name: options.name,
            plugin: options.plugin.0,
            root: options.root,
            plugin_path: options.plugin_path,
            should_register_ts_transpiler: options.should_register_ts_transpiler,
            workspace_root: options.workspace_root,
            message_timeout: if no_timeouts {
                NO_TIMEOUT
            } else {
                MESSAGE_TIMEOUT
            },
            max_message_size: max_message_size(),
            shutdown_grace: SHUTDOWN_GRACE,
            worker,
            socket_path: Arc::new(move || plugin_socket_path(&workspace_root, socket_id())),
        };
        Self {
            client: IsolatedPluginClient::new(options, hooks, spawn_env),
        }
    }

    /// Whether a worker is up. A hook call on a client that is not up starts one.
    #[napi(getter)]
    pub fn alive(&self) -> bool {
        self.client.alive()
    }

    #[napi(getter)]
    pub fn pid(&self) -> Option<u32> {
        self.client.pid()
    }

    #[napi(ts_return_type = "Promise<PluginWorkerLoadResult>")]
    pub async fn load(&self) -> Result<Reply<PluginWorkerLoadResult>> {
        Ok(Reply(self.client.load().await))
    }

    #[napi(
        ts_return_type = "Promise<Array<readonly [plugin: string, file: string, result: import('../project-graph/plugins/public-api').CreateNodesResult]> | null>"
    )]
    pub async fn create_nodes(
        &self,
        config_files: Vec<String>,
        #[napi(ts_arg_type = "import('../project-graph/plugins/public-api').CreateNodesContext")]
        context: Js<CreateNodesContext>,
        options: Option<PluginHookCallOptions>,
    ) -> Result<Reply<Option<Js<CreateNodesResults>>>> {
        let standalone = options.and_then(|o| o.standalone).unwrap_or(false);
        let result = self
            .client
            .create_nodes(config_files, context.0, standalone)
            .await;
        Ok(Reply(result.map(|r| r.map(Js))))
    }

    #[napi(
        ts_return_type = "Promise<Array<import('../project-graph/project-graph-builder').RawProjectGraphDependency> | null>"
    )]
    pub async fn create_dependencies(
        &self,
        #[napi(
            ts_arg_type = "import('../project-graph/plugins/public-api').CreateDependenciesContext"
        )]
        context: Js<CreateDependenciesContext>,
    ) -> Result<Reply<Option<Js<Vec<RawProjectGraphDependency>>>>> {
        let result = self.client.create_dependencies(Arc::new(context.0)).await;
        Ok(Reply(result.map(|r| r.map(Js))))
    }

    #[napi(
        ts_return_type = "Promise<import('../project-graph/plugins/public-api').ProjectsMetadata | null>"
    )]
    pub async fn create_metadata(
        &self,
        #[napi(ts_arg_type = "import('../config/project-graph').ProjectGraph")] graph: Js<
            ProjectGraph,
        >,
        #[napi(
            ts_arg_type = "import('../project-graph/plugins/public-api').CreateMetadataContext"
        )]
        context: Js<CreateMetadataContext>,
    ) -> Result<Reply<Option<Js<ProjectsMetadata>>>> {
        let result = self
            .client
            .create_metadata(Arc::new(graph.0), context.0)
            .await;
        Ok(Reply(result.map(|r| r.map(Js))))
    }

    #[napi(ts_return_type = "Promise<Record<string, string> | null>")]
    pub async fn pre_tasks_execution(
        &self,
        #[napi(
            ts_arg_type = "import('../project-graph/plugins/public-api').PreTasksExecutionContext"
        )]
        context: Js<PreTasksExecutionContext>,
    ) -> Result<Reply<Option<Js<IndexMap<String, String>>>>> {
        let result = self.client.pre_tasks_execution(context.0).await;
        Ok(Reply(result.map(|r| r.map(Js))))
    }

    #[napi(ts_return_type = "Promise<void>")]
    pub async fn post_tasks_execution(
        &self,
        #[napi(
            ts_arg_type = "import('../project-graph/plugins/task-results-stub').MaybeStubbedPostTasksExecutionContext"
        )]
        context: Js<MaybeStubbedPostTasksExecutionContext>,
    ) -> Result<Reply<()>> {
        let result = self.client.post_tasks_execution(context.0).await;
        Ok(Reply(result))
    }

    /// Sends `env` to a running worker, and starts the next worker with
    /// `spawnEnv`. Resolves without sending when no worker is running.
    #[napi(ts_return_type = "Promise<void>")]
    pub async fn set_worker_env(
        &self,
        env: HashMap<String, String>,
        spawn_env: HashMap<String, String>,
    ) -> Result<Reply<()>> {
        Ok(Reply(self.client.set_worker_env(env, spawn_env).await))
    }

    #[napi]
    pub fn notify_phase_aborted(&self, phase: String, last_completed_hook: String) {
        if let (Ok(phase), Ok(hook)) = (
            phase.parse::<PluginPhase>(),
            last_completed_hook.parse::<PluginHook>(),
        ) {
            self.client.notify_phase_aborted(phase, hook);
        }
    }

    #[napi]
    pub fn dispose(&self) {
        self.client.dispose();
    }

    #[napi]
    pub fn shutdown(&self) {
        self.client.shutdown();
    }
}

/// The pid for diagnostics, a counter so ids never repeat in this process,
/// and random bytes for a pid reused across runs.
fn socket_id() -> String {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let counter = COUNTER.fetch_add(1, Ordering::Relaxed);
    let random = u32::from_be_bytes(rand::random());
    format!("{}-{}-{random:08x}", std::process::id(), base36(counter))
}

fn base36(mut n: u64) -> String {
    const DIGITS: &[u8; 36] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let mut digits = Vec::new();
    loop {
        digits.push(DIGITS[(n % 36) as usize]);
        n /= 36;
        if n == 0 {
            break;
        }
    }
    digits.reverse();
    String::from_utf8(digits).expect("ASCII digits")
}

fn env_is_true(name: &str) -> bool {
    std::env::var(name).is_ok_and(|value| value == "true")
}

/// What a call settles with, converted on the JS thread.
pub struct Reply<T>(std::result::Result<T, Failure>);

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
            Err(Failure::Client(error)) => Err(unsafe { client_error(env, &error)? }),
            Err(Failure::Worker(error)) => {
                let value = unsafe { DaemonValue::to_napi_value(env, error)? };
                Err(napi::Error::from(unsafe {
                    Unknown::from_napi_value(env, value)?
                }))
            }
        }
    }
}

/// An `Error` with the failure's code, and its exit when it has one.
unsafe fn client_error(
    env: napi::sys::napi_env,
    error: &IsolatedPluginClientError,
) -> Result<napi::Error> {
    use napi::sys;
    let code: IsolatedPluginClientErrorCode = error.code();
    let code = unsafe { IsolatedPluginClientErrorCode::to_napi_value(env, code)? };
    let message = unsafe { String::to_napi_value(env, error.to_string())? };
    let mut js_error = std::ptr::null_mut();
    check_status!(unsafe { sys::napi_create_error(env, code, message, &mut js_error) })?;
    if let Some(exit) = error.exit() {
        let fields = [
            (
                c"exitCode",
                exit.code.map(|c| DaemonValue::Number(c.into())),
            ),
            (c"signal", exit.signal.clone().map(DaemonValue::String)),
        ];
        for (name, value) in fields {
            let value = unsafe { DaemonValue::to_napi_value(env, value.unwrap_or_default())? };
            check_status!(unsafe {
                sys::napi_set_named_property(env, js_error, name.as_ptr(), value)
            })?;
        }
    }
    Ok(napi::Error::from(unsafe {
        Unknown::from_napi_value(env, js_error)?
    }))
}
