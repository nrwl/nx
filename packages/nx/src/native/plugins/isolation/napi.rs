//! `NativePluginWorkerHost`, the JS face of the Rust plugin host: one method
//! per worker request. Plugin contexts cross as napi values and results come
//! back built from the worker's bytes. A hook resolves with the worker's
//! payload, `{ success: false, error }` included; `load` rejects with the
//! error value the plugin threw. Anything else the host cannot do rejects
//! with an `Error` carrying a `PluginHostErrorCode`.

use napi::bindgen_prelude::*;
use napi::threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode};
use std::collections::HashMap;
use std::sync::Arc;

use super::error::{Failure, PluginHostError, PluginHostErrorCode};
use super::host::{
    LogHandler, MESSAGE_TIMEOUT, NO_TIMEOUT, OutputHandler, OutputStream, PluginHost,
    PluginHostHooks, PluginHostOptions, SpawnedHandler, WorkerSpawn,
};
use super::lifecycle::{PluginHook, PluginPhase};
use super::messages::{
    ContextPayload, CreateMetadataPayload, CreateNodesPayload, PluginWorkerLoadResult,
    PluginWorkerRequest,
};
use crate::native::ipc::framing::max_message_size;
use crate::native::ipc::to_js::payload_to_js;
use crate::native::ipc::value::DaemonValue;

#[napi(object, object_to_js = false)]
pub struct NativePluginWorkerHostOptions {
    #[napi(ts_type = "import('../config/nx-json').PluginConfiguration")]
    pub plugin: DaemonValue,
    /// The resolved plugin name, until the worker reports its own.
    pub name: String,
    pub root: String,
    pub plugin_path: String,
    #[napi(js_name = "shouldRegisterTSTranspiler")]
    pub should_register_ts_transpiler: bool,
    pub workspace_root: String,
}

/// How to start a worker: the command, the socket it will listen on, and the
/// environment it inherits.
#[napi(object, object_to_js = false)]
pub struct PluginWorkerSpawn {
    pub program: String,
    pub args: Vec<String>,
    pub socket_path: String,
    pub cwd: String,
    pub env: HashMap<String, String>,
}

impl From<PluginWorkerSpawn> for WorkerSpawn {
    fn from(spawn: PluginWorkerSpawn) -> Self {
        Self {
            program: spawn.program,
            args: spawn.args,
            socket_path: spawn.socket_path.into(),
            cwd: spawn.cwd.into(),
            env: spawn.env,
        }
    }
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

/// Held weakly: a worker's callbacks must not keep the host process alive.
type Weak<T> = ThreadsafeFunction<T, Unknown<'static>, T, Status, false, true>;

#[napi]
pub struct NativePluginWorkerHost {
    host: PluginHost,
}

#[napi]
impl NativePluginWorkerHost {
    /// The environment is read here, on the JS thread.
    #[napi(constructor)]
    pub fn new(
        options: NativePluginWorkerHostOptions,
        #[napi(ts_arg_type = "(log: PluginWorkerLog) => void")] on_log: Option<
            Weak<PluginWorkerLog>,
        >,
        #[napi(ts_arg_type = "(output: PluginWorkerOutput) => void")] on_output: Option<
            Weak<PluginWorkerOutput>,
        >,
        #[napi(ts_arg_type = "(pid: number) => void")] on_spawned: Option<Weak<u32>>,
    ) -> Self {
        let no_timeouts = env_is_true("NX_PLUGIN_NO_TIMEOUTS");
        let hooks = PluginHostHooks {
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
        let options = PluginHostOptions {
            name: options.name,
            plugin: options.plugin,
            root: options.root,
            plugin_path: options.plugin_path,
            should_register_ts_transpiler: options.should_register_ts_transpiler,
            workspace_root: options.workspace_root,
            message_timeout: if no_timeouts {
                NO_TIMEOUT
            } else {
                MESSAGE_TIMEOUT
            },
            binary: env_is_true("NX_USE_BINARY_SERIALIZER"),
            max_message_size: max_message_size(),
        };
        Self {
            host: PluginHost::new(options, hooks),
        }
    }

    /// Whether a worker is up. A hook call on a host that is not up needs a
    /// spawn to restart it with.
    #[napi(getter)]
    pub fn alive(&self) -> bool {
        self.host.alive()
    }

    #[napi(getter)]
    pub fn pid(&self) -> Option<u32> {
        self.host.pid()
    }

    #[napi(ts_return_type = "Promise<PluginWorkerLoadResult>")]
    pub async fn load(&self, spawn: PluginWorkerSpawn) -> Result<Reply<PluginWorkerLoadResult>> {
        Ok(Reply(self.host.load(spawn.into()).await))
    }

    #[napi(ts_return_type = "Promise<any>")]
    pub async fn create_nodes(
        &self,
        config_files: Vec<String>,
        #[napi(ts_arg_type = "import('../project-graph/plugins/public-api').CreateNodesContext")]
        context: DaemonValue,
        spawn: Option<PluginWorkerSpawn>,
    ) -> Result<Reply<HookResult>> {
        let request = PluginWorkerRequest::CreateNodes {
            payload: CreateNodesPayload {
                config_files,
                context,
            },
        };
        self.call(PluginHook::CreateNodes, spawn, request).await
    }

    #[napi(ts_return_type = "Promise<any>")]
    pub async fn create_dependencies(
        &self,
        #[napi(
            ts_arg_type = "import('../project-graph/plugins/public-api').CreateDependenciesContext"
        )]
        context: DaemonValue,
        spawn: Option<PluginWorkerSpawn>,
    ) -> Result<Reply<HookResult>> {
        let request = PluginWorkerRequest::CreateDependencies {
            payload: ContextPayload { context },
        };
        self.call(PluginHook::CreateDependencies, spawn, request)
            .await
    }

    #[napi(ts_return_type = "Promise<any>")]
    pub async fn create_metadata(
        &self,
        #[napi(ts_arg_type = "import('../config/project-graph').ProjectGraph")] graph: DaemonValue,
        #[napi(
            ts_arg_type = "import('../project-graph/plugins/public-api').CreateMetadataContext"
        )]
        context: DaemonValue,
        spawn: Option<PluginWorkerSpawn>,
    ) -> Result<Reply<HookResult>> {
        let request = PluginWorkerRequest::CreateMetadata {
            payload: CreateMetadataPayload { graph, context },
        };
        self.call(PluginHook::CreateMetadata, spawn, request).await
    }

    #[napi(ts_return_type = "Promise<any>")]
    pub async fn pre_tasks_execution(
        &self,
        #[napi(
            ts_arg_type = "import('../project-graph/plugins/public-api').PreTasksExecutionContext"
        )]
        context: DaemonValue,
        spawn: Option<PluginWorkerSpawn>,
    ) -> Result<Reply<HookResult>> {
        let request = PluginWorkerRequest::PreTasksExecution {
            payload: ContextPayload { context },
        };
        self.call(PluginHook::PreTasksExecution, spawn, request)
            .await
    }

    #[napi(ts_return_type = "Promise<any>")]
    pub async fn post_tasks_execution(
        &self,
        #[napi(
            ts_arg_type = "import('../project-graph/plugins/task-results-stub').MaybeStubbedPostTasksExecutionContext"
        )]
        context: DaemonValue,
        spawn: Option<PluginWorkerSpawn>,
    ) -> Result<Reply<HookResult>> {
        let request = PluginWorkerRequest::PostTasksExecution {
            payload: ContextPayload { context },
        };
        self.call(PluginHook::PostTasksExecution, spawn, request)
            .await
    }

    /// Resolves to `null` when no worker is running to take it.
    #[napi(ts_return_type = "Promise<any>")]
    pub async fn set_worker_env(&self, env: HashMap<String, String>) -> Result<Reply<HookResult>> {
        Ok(Reply(self.host.set_worker_env(env).await.map(HookResult)))
    }

    #[napi]
    pub fn notify_phase_aborted(&self, phase: String, last_completed_hook: String) {
        if let (Ok(phase), Ok(hook)) = (
            phase.parse::<PluginPhase>(),
            last_completed_hook.parse::<PluginHook>(),
        ) {
            self.host.notify_phase_aborted(phase, hook);
        }
    }

    #[napi]
    pub fn dispose(&self) {
        self.host.dispose();
    }

    #[napi]
    pub fn shutdown(&self) {
        self.host.shutdown();
    }
}

impl NativePluginWorkerHost {
    async fn call(
        &self,
        hook: PluginHook,
        spawn: Option<PluginWorkerSpawn>,
        request: PluginWorkerRequest,
    ) -> Result<Reply<HookResult>> {
        let result = self
            .host
            .call_hook(hook, spawn.map(Into::into), request)
            .await;
        Ok(Reply(result.map(HookResult)))
    }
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
            Err(Failure::Host(error)) => Err(unsafe { host_error(env, &error)? }),
            Err(Failure::Worker(error)) => {
                let value = unsafe { DaemonValue::to_napi_value(env, error)? };
                Err(napi::Error::from(unsafe {
                    Unknown::from_napi_value(env, value)?
                }))
            }
        }
    }
}

/// A result's `payload`, or `null` for a hook the worker no longer offers.
pub struct HookResult(Option<Vec<u8>>);

impl TypeName for HookResult {
    fn type_name() -> &'static str {
        "HookResult"
    }

    fn value_type() -> ValueType {
        ValueType::Unknown
    }
}

impl ToNapiValue for HookResult {
    unsafe fn to_napi_value(env: napi::sys::napi_env, val: Self) -> Result<napi::sys::napi_value> {
        use napi::sys;
        let Some(frame) = val.0 else {
            return unsafe { Null::to_napi_value(env, Null) };
        };
        let message = match unsafe { payload_to_js(env, &frame) } {
            Ok(message) => message,
            Err(error) => {
                return Err(unsafe {
                    host_error(
                        env,
                        &PluginHostError::UnexpectedResult(error.reason.clone()),
                    )?
                });
            }
        };
        let mut payload = std::ptr::null_mut();
        check_status!(unsafe {
            sys::napi_get_named_property(env, message, c"payload".as_ptr(), &mut payload)
        })?;
        Ok(payload)
    }
}

/// An `Error` with the failure's code, and its exit when it has one.
unsafe fn host_error(env: napi::sys::napi_env, error: &PluginHostError) -> Result<napi::Error> {
    use napi::sys;
    let code: PluginHostErrorCode = error.code();
    let code = unsafe { PluginHostErrorCode::to_napi_value(env, code)? };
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
