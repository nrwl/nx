//! The graph engine's JS face: a `WorkspaceContext` is configured with the
//! JS callbacks the engine needs, then builds the graph from its own files.

use futures::FutureExt;
use napi::bindgen_prelude::*;
use napi::threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode};
use std::collections::HashMap;
use std::sync::Arc;

use nx_core::plugins::isolation::spawn::ClientLimits;
use nx_core::project_graph::assemble::built::NativeGraphInput;
use nx_core::project_graph::assemble::pipeline::WorkspaceSnapshot;
use nx_core::project_graph::engine::graph::{EngineFailure, GraphEngine, GraphStatus};
use nx_core::project_graph::engine::registry::{
    self, OnSpawned, PluginRegistry, PluginResolution, RegisteredPlugin,
};

use crate::daemon::messages::EmitLog;
use crate::ipc::js::Js;
use crate::plugins::isolation::{
    NativeIsolatedPluginClientOptions, PluginWorkerOutput, Weak, client_error, client_hooks,
    plugin_sockets,
};
use crate::project_graph::assemble::{
    HookSettledCallback, NativeProjectGraphBuild, ResolveExecutorsCallback, executor_resolver,
    hook_settled_handler, project_graph_build,
};
use crate::workspace::context::WorkspaceContext;

type ReadInputsCallback =
    ThreadsafeFunction<(), Promise<Js<NativeGraphInput>>, (), Status, false, false>;

type ResolvePluginsCallback = ThreadsafeFunction<
    Js<PluginResolution>,
    Promise<Vec<ResolvedPlugin>>,
    Js<PluginResolution>,
    Status,
    false,
    false,
>;

type PluginsReadyCallback = ThreadsafeFunction<
    Vec<GraphPluginInfo>,
    Unknown<'static>,
    Vec<GraphPluginInfo>,
    Status,
    false,
    false,
>;

/// A plugin JS resolved: its host's options, its position in nx.json
/// `plugins`, and whether it is one of Nx's default plugins.
#[napi(object, object_to_js = false)]
pub struct ResolvedPlugin {
    pub options: NativeIsolatedPluginClientOptions,
    pub index: Option<u32>,
    pub is_default: bool,
}

impl From<ResolvedPlugin> for registry::ResolvedPlugin {
    fn from(plugin: ResolvedPlugin) -> Self {
        Self {
            spec: plugin.options.into(),
            index: plugin.index,
            is_default: plugin.is_default,
        }
    }
}

/// A plugin a build is about to run: its name and the capabilities its
/// worker reported.
#[napi(object, object_from_js = false)]
pub struct GraphPluginInfo {
    pub name: String,
    pub create_nodes_pattern: Option<String>,
    pub has_create_dependencies: bool,
    pub has_create_metadata: bool,
    pub has_pre_tasks_execution: bool,
    pub has_post_tasks_execution: bool,
}

impl From<&Arc<RegisteredPlugin>> for GraphPluginInfo {
    fn from(plugin: &Arc<RegisteredPlugin>) -> Self {
        Self {
            name: plugin.name.clone(),
            create_nodes_pattern: plugin.create_nodes_pattern.clone(),
            has_create_dependencies: plugin.has_create_dependencies,
            has_create_metadata: plugin.has_create_metadata,
            has_pre_tasks_execution: plugin.has_pre_tasks_execution,
            has_post_tasks_execution: plugin.has_post_tasks_execution,
        }
    }
}

/// A plugin worker a host started.
#[napi(object, object_from_js = false)]
pub struct SpawnedPluginWorker {
    pub pid: u32,
    pub name: String,
    pub index: Option<u32>,
}

/// A plugin whose worker did not take the environment it was sent.
#[napi(object, object_from_js = false)]
pub struct PluginEnvFailure {
    pub plugin: String,
    pub message: String,
}

impl From<registry::PluginEnvFailure> for PluginEnvFailure {
    fn from(failure: registry::PluginEnvFailure) -> Self {
        Self {
            plugin: failure.plugin,
            message: failure.message,
        }
    }
}

/// Where a watched graph stands: changed and rebuilding, or rebuilt for the
/// files as of `generation`.
#[napi(object, object_from_js = false)]
pub struct ProjectGraphStatus {
    #[napi(ts_type = "'pending' | 'updated' | 'failed'")]
    pub status: String,
    pub generation: u32,
    /// Why the build failed, for `failed`.
    pub error: Option<String>,
}

/// A watched graph's build. `revision` changes only when the graph is
/// rebuilt; a change that leaves the files as they were keeps it. `build` is
/// unset for the revision the caller already has.
#[napi(object, object_from_js = false)]
pub struct ProjectGraphRevision {
    pub revision: u32,
    pub build: Option<NativeProjectGraphBuild>,
}

/// A build's result, rejected on the JS thread as the plugin host's coded
/// error when the host failed.
pub struct EngineReply<T>(std::result::Result<T, EngineFailure>);

impl<T> TypeName for EngineReply<T> {
    fn type_name() -> &'static str {
        "EngineReply"
    }

    fn value_type() -> ValueType {
        ValueType::Unknown
    }
}

impl<T: ToNapiValue> ToNapiValue for EngineReply<T> {
    unsafe fn to_napi_value(env: napi::sys::napi_env, val: Self) -> Result<napi::sys::napi_value> {
        match val.0 {
            Ok(value) => unsafe { T::to_napi_value(env, value) },
            Err(EngineFailure::Host(error)) => Err(unsafe { client_error(env, &error)? }),
            Err(EngineFailure::Other(message)) => Err(Error::from_reason(message)),
        }
    }
}

#[napi]
impl WorkspaceContext {
    /// Sets up the graph engine. Plugin hosts start on the first build; the
    /// environment they read is captured here, on the JS thread.
    #[napi]
    #[allow(clippy::too_many_arguments)]
    pub fn configure_project_graph(
        &self,
        #[napi(
            ts_arg_type = "() => Promise<import('../project-graph/build-project-graph-native').NativeProjectGraphBuildInput>"
        )]
        read_inputs: ReadInputsCallback,
        #[napi(
            ts_arg_type = "(resolution: { plugins: import('../config/nx-json').PluginConfiguration[]; defaultPlugins: string[]; projects: Record<string, import('../config/workspace-json-project-json').ProjectConfiguration> | null }) => Promise<ResolvedPlugin[]>"
        )]
        resolve_plugins: ResolvePluginsCallback,
        #[napi(
            ts_arg_type = "(lookup: { executors: string[]; projects: Record<string, import('../config/workspace-json-project-json').ProjectConfiguration> }) => Promise<Record<string, boolean>>"
        )]
        resolve_executors: ResolveExecutorsCallback,
        #[napi(ts_arg_type = "(log: EmitLog) => void")] on_log: Option<Weak<EmitLog>>,
        #[napi(ts_arg_type = "(output: PluginWorkerOutput) => void")] on_output: Option<
            Weak<PluginWorkerOutput>,
        >,
        #[napi(ts_arg_type = "(worker: SpawnedPluginWorker) => void")] on_spawned: Option<
            Weak<SpawnedPluginWorker>,
        >,
    ) {
        let resolve_plugins = Arc::new(resolve_plugins);
        let resolve = Arc::new(move |resolution: PluginResolution| {
            let callback = Arc::clone(&resolve_plugins);
            async move {
                let resolved = callback
                    .call_async(Js(resolution))
                    .await
                    .map_err(|e| anyhow::anyhow!(e.to_string()))?
                    .await
                    .map_err(|e| anyhow::anyhow!(e.to_string()))?;
                Ok(resolved.into_iter().map(Into::into).collect())
            }
            .boxed()
        });
        let read_inputs = Arc::new(read_inputs);
        let read = Arc::new(move || {
            let callback = Arc::clone(&read_inputs);
            // Kept as `napi::Error`, so a rejection reaches JS as the value thrown.
            async move {
                Ok(callback
                    .call_async(())
                    .await
                    .map_err(anyhow::Error::new)?
                    .await
                    .map_err(anyhow::Error::new)?
                    .0)
            }
            .boxed()
        });
        let registry = PluginRegistry::new(
            resolve,
            client_hooks(on_log, on_output, None),
            on_spawned.map(|callback| {
                Arc::new(move |pid, name: &str, index| {
                    callback.call(
                        SpawnedPluginWorker {
                            pid,
                            name: name.into(),
                            index,
                        },
                        ThreadsafeFunctionCallMode::NonBlocking,
                    );
                }) as OnSpawned
            }),
            ClientLimits::from_env(),
            plugin_sockets(&self.inner.workspace_root()),
        );
        let engine = GraphEngine::new(
            registry,
            read,
            Arc::new(executor_resolver(Arc::new(resolve_executors))),
        );
        if let Some(previous) = self.inner.set_graph_engine(Some(Arc::new(engine))) {
            self.stop_engine(previous);
        }
    }

    /// Builds the graph from this context's files, updating the last build
    /// without errors from the files changed since. A context's first build
    /// reads the file map cache at `fileMapCachePath`, when given;
    /// `onPluginsReady` hears which plugins the build runs before any hook
    /// does, and `onHookSettled` each hook's end.
    #[napi(ts_return_type = "Promise<NativeProjectGraphBuild>")]
    pub fn build_project_graph(
        &self,
        env: Env,
        file_map_cache_path: Option<String>,
        #[napi(ts_arg_type = "(plugins: GraphPluginInfo[]) => void")] on_plugins_ready: Option<
            PluginsReadyCallback,
        >,
        #[napi(ts_arg_type = "(settled: GraphHookSettled) => void")] on_hook_settled: Option<
            HookSettledCallback,
        >,
    ) -> Result<PromiseRaw<'static, EngineReply<NativeProjectGraphBuild>>> {
        let engine = self.configured_engine()?;
        let snapshotter = self.inner.snapshotter();
        let promise = env.spawn_future(async move {
            // Waits out the walk off the JS thread while plugins load.
            let snapshot = tokio::task::spawn_blocking(move || snapshotter());
            let snapshot = async move {
                let (files, reader) = snapshot.await.expect("the workspace snapshot panicked");
                WorkspaceSnapshot { files, reader }
            };
            let on_settled = hook_settled_handler(on_hook_settled.map(Arc::new));
            let on_plugins_ready = |plugins: &[Arc<RegisteredPlugin>]| {
                if let Some(ready) = &on_plugins_ready {
                    ready.call(
                        plugins.iter().map(GraphPluginInfo::from).collect(),
                        ThreadsafeFunctionCallMode::NonBlocking,
                    );
                }
            };
            let built = engine
                .run(
                    snapshot,
                    file_map_cache_path.as_deref(),
                    &on_settled,
                    &on_plugins_ready,
                )
                .await;
            match built {
                Ok(built) => Ok(EngineReply(Ok(project_graph_build(&built)))),
                Err(error) => Ok(EngineReply(Err(thrown_or_failure(error)?))),
            }
        })?;
        Ok(unsafe { static_promise(promise) })
    }

    /// Rebuilds the graph whenever this context's files change, reporting
    /// each change and each rebuild to `onStatus`. The first build reads the
    /// file map cache at `fileMapCachePath`, when given.
    #[napi]
    pub fn watch_project_graph(
        &self,
        file_map_cache_path: Option<String>,
        #[napi(ts_arg_type = "(status: ProjectGraphStatus) => void")] on_status: Weak<
            ProjectGraphStatus,
        >,
    ) -> Result<()> {
        let engine = self.configured_engine()?;
        let first = engine.start_watch(Arc::new(move |status: GraphStatus, generation, error| {
            on_status.call(
                ProjectGraphStatus {
                    status: status.as_str().into(),
                    generation,
                    error,
                },
                ThreadsafeFunctionCallMode::NonBlocking,
            );
        }));
        if !first {
            return Ok(());
        }
        let observed = Arc::downgrade(&engine);
        self.inner.observe_changes(Some(Arc::new(move || {
            if let Some(engine) = observed.upgrade() {
                engine.invalidate();
            }
        })));
        engine.invalidate();
        napi::bindgen_prelude::spawn(
            engine.recompute(self.inner.snapshotter(), file_map_cache_path),
        );
        Ok(())
    }

    /// The watched graph for the files as of now, once it is rebuilt; without
    /// its build when that is `knownRevision`.
    #[napi(ts_return_type = "Promise<ProjectGraphRevision>")]
    pub fn project_graph(
        &self,
        env: Env,
        known_revision: Option<u32>,
    ) -> Result<PromiseRaw<'static, EngineReply<ProjectGraphRevision>>> {
        let engine = self.configured_engine()?;
        if !engine.is_watched() {
            return Err(Error::from_reason("The project graph is not watched"));
        }
        let promise = env.spawn_future(async move {
            let current = engine.current(known_revision).await;
            Ok(EngineReply(current.map(|current| ProjectGraphRevision {
                revision: current.revision,
                build: current.build.map(|built| project_graph_build(&built)),
            })))
        })?;
        Ok(unsafe { static_promise(promise) })
    }

    /// The generation of the files the watched graph is being built for:
    /// bumped by every change, and reached by `projectGraph`.
    #[napi]
    pub fn project_graph_generation(&self) -> u32 {
        self.inner
            .graph_engine()
            .map_or(0, |engine| engine.generation())
    }

    /// Marks the watched graph stale for a change outside the files, such as
    /// the environment plugins run in.
    #[napi]
    pub fn invalidate_project_graph(&self) {
        if let Some(engine) = self.inner.graph_engine() {
            engine.force_invalidate();
        }
    }

    /// Rebuilds the watched graph when it failed for the files as of now,
    /// since the cause may be outside them. A rebuild already due is left be.
    #[napi]
    pub fn retry_project_graph(&self) {
        if self
            .inner
            .graph_engine()
            .is_some_and(|engine| engine.latest_build_failed())
        {
            self.invalidate_project_graph();
        }
    }

    /// Sends `env` to the engine's running plugin workers, and has later ones
    /// start with `spawnEnv`. Resolves with the plugins that did not take it.
    #[napi(ts_return_type = "Promise<PluginEnvFailure[]>")]
    pub fn set_project_graph_worker_env(
        &self,
        env: Env,
        worker_env: HashMap<String, String>,
        spawn_env: HashMap<String, String>,
    ) -> Result<PromiseRaw<'static, Vec<PluginEnvFailure>>> {
        let engine = self.configured_engine()?;
        let promise = env.spawn_future(async move {
            let failures = engine.set_worker_env(worker_env, spawn_env).await;
            Ok(failures.into_iter().map(Into::into).collect())
        })?;
        Ok(unsafe { static_promise(promise) })
    }

    /// Stops the engine's recompute and plugin workers.
    #[napi]
    pub fn dispose_project_graph(&self) {
        if let Some(engine) = self.inner.set_graph_engine(None) {
            self.stop_engine(engine);
        }
    }
}

impl WorkspaceContext {
    /// The engine, for a call on the JS thread: the socket directory its
    /// workers use comes from the environment, which only that thread may read.
    fn configured_engine(&self) -> Result<Arc<GraphEngine>> {
        let engine = self
            .inner
            .graph_engine()
            .ok_or_else(|| Error::from_reason("The project graph engine is not configured"))?;
        engine.set_sockets(plugin_sockets(&self.inner.workspace_root()));
        Ok(engine)
    }

    fn stop_engine(&self, engine: Arc<GraphEngine>) {
        if engine.is_watched() {
            self.inner.observe_changes(None);
        }
        engine.stop();
        napi::bindgen_prelude::spawn(async move { engine.dispose_plugins().await });
    }
}

/// The JS error a callback rejected with, as it was thrown, as the error; any
/// other failure as the value.
fn thrown_or_failure(error: anyhow::Error) -> Result<EngineFailure> {
    match error.downcast::<Error>() {
        Ok(thrown) => Err(thrown),
        Err(error) => Ok(error.into()),
    }
}

/// # Safety
/// The promise is a GC-managed JS value that outlives the frame it was made in.
unsafe fn static_promise<T>(promise: PromiseRaw<'_, T>) -> PromiseRaw<'static, T> {
    unsafe { std::mem::transmute::<PromiseRaw<'_, T>, PromiseRaw<'static, T>>(promise) }
}
