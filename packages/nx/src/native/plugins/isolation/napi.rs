//! `NativeIsolatedPluginClient`, the JS face of the Rust plugin client: one method
//! per worker request. Contexts and results cross as the types in
//! `plugins/public_api.rs`. A hook or `load` whose plugin threw rejects with
//! the error value the worker sent; anything else the client cannot do rejects
//! with an `Error` carrying a `IsolatedPluginClientErrorCode`.

use futures::FutureExt;
use futures::future::BoxFuture;
use napi::bindgen_prelude::*;
use napi::threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode};
use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use super::cache::{CacheHost, EvaluationCache, EvaluationCacheOptions, HostEnv};
use super::client::{
    IsolatedPluginClient, IsolatedPluginClientHooks, IsolatedPluginClientOptions, LogHandler,
    MESSAGE_TIMEOUT, NO_TIMEOUT, OutputHandler, OutputStream, SpawnedHandler,
};
use super::error::{Failure, IsolatedPluginClientError, IsolatedPluginClientErrorCode};
use super::graph_calls::Caching;
use super::launcher::{IsolatedPluginLauncher, SocketPathSource, socket_id};
use super::lifecycle::{PluginHook, PluginPhase};
use super::messages::{
    CreateNodesResults, EnvMutations, MaybeStubbedPostTasksExecutionContext,
    PluginWorkerLoadPayload, PluginWorkerLoadResult,
};
use super::tracer::Tracer;
use crate::native::config::nx_json::PluginConfiguration;
use crate::native::daemon::messages::EmitLog;
use crate::native::db::plugin_cache::PluginCache;
use crate::native::ipc::framing::max_message_size;
use crate::native::ipc::js::Js;
use crate::native::ipc::relayed::Relayed;
use crate::native::ipc::value::DaemonValue;
use crate::native::plugins::public_api::{
    CreateDependenciesContext, CreateMetadataContext, CreateNodesContext, PreTasksExecutionContext,
    ProjectsMetadata, RawProjectGraphDependency,
};
use crate::native::plugins::recording::RecordingDirs;
use crate::native::project_graph::ProjectGraph;
use crate::native::utils::socket_path::PluginSocketDir;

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
    pub plugin: Js<Relayed<PluginConfiguration>>,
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
    /// What the first worker inherits, until `setSpawnEnv` replaces it.
    pub env: HashMap<String, String>,
}

#[napi(object, object_from_js = false)]
pub struct PluginWorkerOutput {
    /// `stdout` or `stderr`.
    pub stream: String,
    pub chunk: Buffer,
}

/// How to reuse a plugin's results. See `isolation/evaluation-cache.ts`.
#[napi(object, object_to_js = false)]
pub struct IsolatedPluginCacheOptions {
    /// What decides which plugin code runs and on what.
    pub identity: Vec<String>,
    /// Names the plugin in logs.
    pub plugin: String,
    pub dirs: RecordingDirs,
    /// Directories that change for reasons unrelated to what a plugin computes.
    pub ignored_dirs: Vec<String>,
    pub on_daemon: bool,
    /// How long this process has run, in seconds.
    pub process_uptime: f64,
    pub tracer: PluginTracerOptions,
}

#[napi(object, object_to_js = false)]
pub struct PluginTracerOptions {
    /// The library injected into workers, or on Windows the program that does it.
    pub library: String,
    /// The first line of a read log.
    pub log_header: String,
    pub sip_dir: Option<String>,
    /// The worker's entry script.
    pub worker_script: String,
}

type HostCall<Args, T> = ThreadsafeFunction<Args, Promise<T>, Args, Status, false, true>;

struct JsCacheHost {
    glob_files: Arc<HostCall<Vec<String>, Vec<String>>>,
    package_manager: Arc<HostCall<(), Option<String>>>,
    worker_env: Arc<HostCall<(), HashMap<String, String>>>,
}

impl CacheHost for JsCacheHost {
    fn glob_files(&self, patterns: Vec<String>) -> BoxFuture<'static, anyhow::Result<Vec<String>>> {
        call_host(&self.glob_files, patterns)
    }

    fn package_manager(&self) -> BoxFuture<'static, Option<String>> {
        call_host(&self.package_manager, ())
            .map(|answer| answer.ok().flatten())
            .boxed()
    }

    fn worker_env(&self) -> BoxFuture<'static, HashMap<String, String>> {
        call_host(&self.worker_env, ())
            .map(|answer| answer.unwrap_or_default())
            .boxed()
    }
}

fn call_host<Args, T>(
    function: &Arc<HostCall<Args, T>>,
    args: Args,
) -> BoxFuture<'static, anyhow::Result<T>>
where
    Args: JsValuesTupleIntoVec + Send + 'static,
    T: FromNapiValue + Send + 'static,
{
    let function = Arc::clone(function);
    async move {
        let answer = async { function.call_async(args).await?.await };
        answer.await.map_err(|e| anyhow::anyhow!("{}", e.reason))
    }
    .boxed()
}

/// Held weakly: a worker's callbacks must not keep the client process alive.
type Weak<T> = ThreadsafeFunction<T, Unknown<'static>, T, Status, false, true>;

/// A hook's promise. `null` means the worker no longer offers the hook.
type HookPromise<'env, T> = PromiseRaw<'env, Reply<Option<Js<T>>>>;

#[napi]
pub struct NativeIsolatedPluginClient {
    client: IsolatedPluginClient,
    workspace_root: String,
}

#[napi]
impl NativeIsolatedPluginClient {
    /// Only this and `setSpawnEnv` read the environment. Both run on the JS
    /// thread, where no write to `process.env` can race the read.
    #[napi(constructor)]
    pub fn new(
        options: NativeIsolatedPluginClientOptions,
        #[napi(ts_arg_type = "(log: EmitLog) => void")] on_log: Option<Weak<EmitLog>>,
        #[napi(ts_arg_type = "(output: PluginWorkerOutput) => void")] on_output: Option<
            Weak<PluginWorkerOutput>,
        >,
        #[napi(ts_arg_type = "(pid: number) => void")] on_spawned: Option<Weak<u32>>,
    ) -> Self {
        let no_timeouts = env_is_true("NX_PLUGIN_NO_TIMEOUTS");
        let hooks = IsolatedPluginClientHooks {
            on_log: on_log.map(|callback| {
                Arc::new(move |level, message| {
                    callback.call(
                        EmitLog { level, message },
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
        let workspace_root = options.workspace_root.clone();
        let launcher = IsolatedPluginLauncher::new(
            options.worker.program,
            options.worker.args,
            options.worker.socket_arg as usize,
            options.worker.cwd.into(),
            plugin_sockets(&workspace_root),
            options.worker.env,
        );
        let options = IsolatedPluginClientOptions {
            load: PluginWorkerLoadPayload {
                name: options.name,
                plugin: options.plugin.0,
                root: options.root,
                plugin_path: options.plugin_path,
                should_register_ts_transpiler: options.should_register_ts_transpiler,
            },
            workspace_root: options.workspace_root,
            message_timeout: if no_timeouts {
                NO_TIMEOUT
            } else {
                MESSAGE_TIMEOUT
            },
            max_message_size: max_message_size(),
            shutdown_grace: SHUTDOWN_GRACE,
            launcher,
        };
        Self {
            client: IsolatedPluginClient::new(options, hooks),
            workspace_root,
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

    /// Reuses the plugin's results while the environment `setCacheEnv` gives says
    /// to. Only the first call counts.
    #[napi]
    pub fn use_cache(
        &self,
        db: &PluginCache,
        options: IsolatedPluginCacheOptions,
        #[napi(ts_arg_type = "(patterns: string[]) => Promise<string[]>")] glob_files: HostCall<
            Vec<String>,
            Vec<String>,
        >,
        #[napi(ts_arg_type = "() => Promise<string | null>")] package_manager: HostCall<
            (),
            Option<String>,
        >,
        #[napi(ts_arg_type = "() => Promise<Record<string, string>>")] worker_env: HostCall<
            (),
            HashMap<String, String>,
        >,
    ) {
        let tracer = Tracer {
            library: options.tracer.library.into(),
            log_dir: options.dirs.stamp_dir.clone().into(),
            log_header: options.tracer.log_header,
            sip_dir: options.tracer.sip_dir,
            worker_script: options.tracer.worker_script,
            ignored_dirs: options.ignored_dirs,
        };
        let cache = EvaluationCache::new(EvaluationCacheOptions {
            db: db.clone(),
            identity: options.identity,
            plugin: options.plugin,
            dirs: options.dirs,
            on_daemon: options.on_daemon,
            process_uptime: Duration::try_from_secs_f64(options.process_uptime).unwrap_or_default(),
            host: Arc::new(JsCacheHost {
                glob_files: Arc::new(glob_files),
                package_manager: Arc::new(package_manager),
                worker_env: Arc::new(worker_env),
            }),
        });
        self.client.use_cache(Caching {
            cache: Arc::new(cache),
            tracer: Arc::new(tracer),
        });
    }

    /// The environment the next calls' results depend on, and whether to cache them.
    #[napi]
    pub fn set_cache_env(&self, env: HashMap<String, String>, enabled: bool) {
        self.client.set_cache_env(HostEnv {
            vars: env.into_iter().collect(),
            enabled,
        });
    }

    /// Resolves once no result being stored needs this thread.
    #[napi(ts_return_type = "Promise<void>")]
    pub fn recordings_handed_over<'env>(&self, env: &'env Env) -> Result<PromiseRaw<'env, ()>> {
        let handed_over = self.client.recordings_handed_over();
        env.spawn_future(async move {
            handed_over.await;
            Ok(())
        })
    }

    /// `declared` is what the plugin's manifest says it offers.
    #[napi(ts_return_type = "Promise<PluginWorkerLoadResult>")]
    pub async fn load(
        &self,
        #[napi(ts_arg_type = "PluginWorkerLoadResult | undefined | null")] declared: Option<
            Js<PluginWorkerLoadResult>,
        >,
    ) -> Result<Reply<Js<PluginWorkerLoadResult>>> {
        let declared = declared.map(|declared| declared.0);
        Ok(Reply(self.client.load(declared).await.map(Js)))
    }

    #[napi(
        ts_return_type = "Promise<Array<readonly [plugin: string, file: string, result: import('../project-graph/plugins/public-api').CreateNodesResult]> | null>"
    )]
    pub fn create_nodes<'env>(
        &self,
        env: &'env Env,
        config_files: Vec<String>,
        #[napi(ts_arg_type = "import('../project-graph/plugins/public-api').CreateNodesContext")]
        context: Js<CreateNodesContext>,
        options: Option<PluginHookCallOptions>,
    ) -> Result<HookPromise<'env, CreateNodesResults>> {
        let standalone = options.and_then(|o| o.standalone).unwrap_or(false);
        let result = self
            .client
            .create_nodes(config_files, context.0, standalone);
        env.spawn_future(async move { Ok(Reply(result.await.map(|r| r.map(Js)))) })
    }

    #[napi(
        ts_return_type = "Promise<Array<import('../project-graph/project-graph-builder').RawProjectGraphDependency> | null>"
    )]
    pub fn create_dependencies<'env>(
        &self,
        env: &'env Env,
        #[napi(
            ts_arg_type = "import('../project-graph/plugins/public-api').CreateDependenciesContext"
        )]
        context: Js<CreateDependenciesContext>,
    ) -> Result<HookPromise<'env, Relayed<Vec<RawProjectGraphDependency>>>> {
        let result = self.client.create_dependencies(Arc::new(context.0));
        env.spawn_future(async move { Ok(Reply(result.await.map(|r| r.map(Js)))) })
    }

    #[napi(
        ts_return_type = "Promise<import('../project-graph/plugins/public-api').ProjectsMetadata | null>"
    )]
    pub fn create_metadata<'env>(
        &self,
        env: &'env Env,
        #[napi(ts_arg_type = "import('../config/project-graph').ProjectGraph")] graph: Js<
            Relayed<ProjectGraph>,
        >,
        #[napi(
            ts_arg_type = "import('../project-graph/plugins/public-api').CreateMetadataContext"
        )]
        context: Js<CreateMetadataContext>,
    ) -> Result<HookPromise<'env, Relayed<ProjectsMetadata>>> {
        let result = self.client.create_metadata(Arc::new(graph.0), context.0);
        env.spawn_future(async move { Ok(Reply(result.await.map(|r| r.map(Js)))) })
    }

    #[napi(ts_return_type = "Promise<Record<string, string> | null>")]
    pub fn pre_tasks_execution<'env>(
        &self,
        env: &'env Env,
        #[napi(
            ts_arg_type = "import('../project-graph/plugins/public-api').PreTasksExecutionContext"
        )]
        context: Js<PreTasksExecutionContext>,
    ) -> Result<HookPromise<'env, EnvMutations>> {
        let result = self.client.pre_tasks_execution(context.0);
        env.spawn_future(async move { Ok(Reply(result.await.map(|r| r.map(Js)))) })
    }

    #[napi(ts_return_type = "Promise<void>")]
    pub fn post_tasks_execution<'env>(
        &self,
        env: &'env Env,
        #[napi(
            ts_arg_type = "import('../project-graph/plugins/task-results-stub').MaybeStubbedPostTasksExecutionContext"
        )]
        context: Js<MaybeStubbedPostTasksExecutionContext>,
    ) -> Result<PromiseRaw<'env, Reply<()>>> {
        let result = self.client.post_tasks_execution(context.0);
        env.spawn_future(async move { Ok(Reply(result.await)) })
    }

    /// Sends `workerEnv` to a running worker. Resolves without sending when no
    /// worker is running.
    #[napi(ts_return_type = "Promise<void>")]
    pub fn set_worker_env<'env>(
        &self,
        env: &'env Env,
        worker_env: HashMap<String, String>,
    ) -> Result<PromiseRaw<'env, Reply<()>>> {
        let result = self.client.set_worker_env(worker_env);
        env.spawn_future(async move { Ok(Reply(result.await)) })
    }

    /// The environment the next worker starts with. Its socket directory is
    /// resolved again too, from this process's environment.
    #[napi]
    pub fn set_spawn_env(&self, env: HashMap<String, String>) {
        self.client
            .set_socket_path(plugin_sockets(&self.workspace_root));
        self.client.set_spawn_env(env);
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

/// Resolves the directory now and names a socket in it for each worker.
fn plugin_sockets(workspace_root: &str) -> SocketPathSource {
    let dir = PluginSocketDir::resolve(workspace_root);
    Arc::new(move || dir.as_ref().map_err(Clone::clone)?.socket(socket_id()))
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
