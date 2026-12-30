//! The graph engine's JS face: a `WorkspaceContext` is configured with the
//! JS callbacks the engine needs, then builds the graph from its own files.

use napi::bindgen_prelude::*;
use napi::threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode};
use std::collections::HashMap;
use std::future::Future;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use tokio::sync::Notify;

use super::build::{BuildError, build, diff_files};
use super::registry::{
    OnSpawned, PluginEnvFailure, PluginRegistry, PluginResolution, RegisteredPlugin, RegistryError,
    ResolvedPlugin,
};
use crate::native::daemon::messages::EmitLog;
use crate::native::ipc::js::Js;
use crate::native::plugins::isolation::error::{Failure, IsolatedPluginClientError};
use crate::native::plugins::isolation::napi::{
    ClientLimits, PluginWorkerOutput, Weak, client_error, client_hooks, plugin_sockets,
};
use crate::native::project_graph::assemble::cache::read_file_map_cache;
use crate::native::project_graph::assemble::napi::{
    BuiltGraph, HookSettledCallback, NativeGraphInput, NativeProjectGraphBuild,
    ResolveExecutorsCallback, executor_resolver, hook_settled_handler,
};
use crate::native::project_graph::assemble::pipeline::{
    GraphState, PreviousBuild, WorkspaceSnapshot,
};
use crate::native::types::FileData;
use crate::native::workspace::context::{Snapshotter, WorkspaceContext};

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

/// What a context builds its graph with.
pub struct GraphEngine {
    registry: PluginRegistry,
    read_inputs: Arc<ReadInputsCallback>,
    resolve_executors: Arc<ResolveExecutorsCallback>,
    last: std::sync::Mutex<Option<LastBuild>>,
    watch: Watch,
}

/// The recompute a watched engine runs whenever its context's files change.
#[derive(Default)]
struct Watch {
    /// Bumped by every change; a build is current while it matches.
    generation: AtomicU32,
    pending: AtomicBool,
    /// Set by a change outside the files, which rebuilds even when they are
    /// as the last build saw them.
    forced: AtomicBool,
    revisions: AtomicU32,
    started: AtomicBool,
    stopped: AtomicBool,
    wake: Notify,
    finished: std::sync::Mutex<Option<Arc<Finished>>>,
    settled: Notify,
    on_status: std::sync::Mutex<Option<Weak<ProjectGraphStatus>>>,
}

struct Finished {
    generation: u32,
    revision: u32,
    result: std::result::Result<Arc<BuiltGraph>, EngineFailure>,
}

/// Why a build failed. A plugin whose host failed keeps the host's error, so
/// JS can tell a worker that never started from a plugin that threw.
#[derive(Clone, Debug)]
enum EngineFailure {
    Host(IsolatedPluginClientError),
    Other(String),
}

impl std::fmt::Display for EngineFailure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Host(error) => write!(f, "{error}"),
            Self::Other(message) => f.write_str(message),
        }
    }
}

impl From<Error> for EngineFailure {
    fn from(error: Error) -> Self {
        Self::Other(error.to_string())
    }
}

impl From<BuildError> for EngineFailure {
    fn from(error: BuildError) -> Self {
        match error {
            BuildError::Plugins(RegistryError::Load {
                failure: Failure::Client(error),
                ..
            }) => Self::Host(error),
            error => Self::Other(error.to_string()),
        }
    }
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

impl GraphEngine {
    fn status(&self, status: &str, generation: u32, error: Option<String>) {
        if let Some(callback) = self.watch.on_status.lock().unwrap().as_ref() {
            callback.call(
                ProjectGraphStatus {
                    status: status.into(),
                    generation,
                    error,
                },
                ThreadsafeFunctionCallMode::NonBlocking,
            );
        }
    }

    /// Marks the graph stale and wakes the recompute.
    fn invalidate(&self) {
        let generation = self.watch.generation.fetch_add(1, Ordering::SeqCst) + 1;
        if !self.watch.pending.swap(true, Ordering::SeqCst) {
            self.status("pending", generation, None);
        }
        self.watch.wake.notify_one();
    }

    /// Rebuilds until the graph matches the latest change, one build at a time.
    async fn recompute(
        self: Arc<Self>,
        snapshot: Snapshotter,
        file_map_cache_path: Option<String>,
    ) {
        loop {
            if self.watch.stopped.load(Ordering::SeqCst) {
                return;
            }
            // Read before the snapshot, so a change it races is built again.
            let generation = self.watch.generation.load(Ordering::SeqCst);
            let finished = self.watch.finished.lock().unwrap().clone();
            if finished.is_none() {
                // The first build loads plugins while the walk finishes.
                let snapshot = Arc::clone(&snapshot);
                let pending = async move {
                    let (files, reader) = tokio::task::spawn_blocking(move || snapshot())
                        .await
                        .expect("the workspace snapshot panicked");
                    WorkspaceSnapshot { files, reader }
                };
                let result = self
                    .run(pending, file_map_cache_path.as_deref(), None, None)
                    .await;
                self.finish(Finished {
                    generation,
                    revision: self.watch.revisions.fetch_add(1, Ordering::SeqCst) + 1,
                    result: result.map(Arc::new),
                });
            } else if finished
                .as_ref()
                .is_some_and(|f| f.generation != generation)
            {
                let (files, reader) = snapshot();
                let forced = self.watch.forced.swap(false, Ordering::SeqCst);
                let unchanged = finished.filter(|f| {
                    !forced
                        && f.result
                            .as_ref()
                            .is_ok_and(|built| same_files(built.files(), &files))
                });
                let finished = match unchanged {
                    Some(f) => Finished {
                        generation,
                        revision: f.revision,
                        result: f.result.clone(),
                    },
                    None => Finished {
                        generation,
                        revision: self.watch.revisions.fetch_add(1, Ordering::SeqCst) + 1,
                        result: self
                            .run(
                                std::future::ready(WorkspaceSnapshot { files, reader }),
                                file_map_cache_path.as_deref(),
                                None,
                                None,
                            )
                            .await
                            .map(Arc::new),
                    },
                };
                self.finish(finished);
            }
            if self.watch.generation.load(Ordering::SeqCst) == generation {
                self.watch.wake.notified().await;
            }
        }
    }

    /// Records a build and tells waiters, and JS when it is current.
    fn finish(&self, finished: Finished) {
        let generation = finished.generation;
        let failure = finished.result.as_ref().err().map(ToString::to_string);
        *self.watch.finished.lock().unwrap() = Some(Arc::new(finished));
        self.watch.settled.notify_waiters();
        if self.watch.generation.load(Ordering::SeqCst) == generation {
            self.watch.pending.store(false, Ordering::SeqCst);
            match failure {
                Some(error) => self.status("failed", generation, Some(error)),
                None => self.status("updated", generation, None),
            }
        }
    }

    /// Builds from `files`, updating the last build without errors, or
    /// starting from the file map cache at `file_map_cache_path` without one.
    async fn run(
        &self,
        snapshot: impl Future<Output = WorkspaceSnapshot> + Send + 'static,
        file_map_cache_path: Option<&str>,
        on_hook_settled: Option<HookSettledCallback>,
        on_plugins_ready: Option<PluginsReadyCallback>,
    ) -> std::result::Result<BuiltGraph, EngineFailure> {
        let input = self
            .read_inputs
            .call_async(())
            .await
            .map_err(|e| EngineFailure::Other(e.to_string()))?
            .await?
            .0;
        let on_settled = hook_settled_handler(on_hook_settled.map(Arc::new));
        let resolve = executor_resolver(Arc::clone(&self.resolve_executors));
        let last = self.last.lock().unwrap().clone();
        let previous = |files: &[FileData]| match last {
            Some(last) => PreviousBuild {
                changes: Some(diff_files(&last.files, files)),
                state: Some(last.state),
                cache: None,
            },
            None => PreviousBuild {
                cache: file_map_cache_path
                    .and_then(|path| read_file_map_cache(std::path::Path::new(path)))
                    .map(Arc::new),
                ..Default::default()
            },
        };
        let built = build(
            &self.registry,
            input,
            snapshot,
            previous,
            &resolve,
            &on_settled,
            &|plugins| {
                if let Some(ready) = &on_plugins_ready {
                    ready.call(
                        plugins.iter().map(GraphPluginInfo::from).collect(),
                        ThreadsafeFunctionCallMode::NonBlocking,
                    );
                }
            },
        )
        .await?;
        let built = BuiltGraph::from(built.outcome);
        if let Some(state) = built.state() {
            *self.last.lock().unwrap() = Some(LastBuild {
                state: Arc::clone(state),
                files: Arc::clone(built.files()),
            });
        }
        Ok(built)
    }
}

/// The last build without errors: its state, and the files it was built from,
/// which the next build diffs its own against.
#[derive(Clone)]
struct LastBuild {
    state: Arc<GraphState>,
    files: Arc<Vec<FileData>>,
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
            Box::pin(async move {
                callback
                    .call_async(Js(resolution))
                    .await
                    .map_err(|e| anyhow::anyhow!(e.to_string()))?
                    .await
                    .map_err(|e| anyhow::anyhow!(e.to_string()))
            })
                as futures::future::BoxFuture<'static, anyhow::Result<Vec<ResolvedPlugin>>>
        });
        let engine = GraphEngine {
            registry: PluginRegistry::new(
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
                plugin_sockets(&self.workspace_root()),
            ),
            read_inputs: Arc::new(read_inputs),
            resolve_executors: Arc::new(resolve_executors),
            last: std::sync::Mutex::new(None),
            watch: Watch::default(),
        };
        if let Some(previous) = self.set_graph_engine(Some(Arc::new(engine))) {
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
        let snapshotter = self.snapshotter();
        let promise = env.spawn_future(async move {
            // Waits out the walk off the JS thread while plugins load.
            let snapshot = tokio::task::spawn_blocking(move || snapshotter());
            let snapshot = async move {
                let (files, reader) = snapshot.await.expect("the workspace snapshot panicked");
                WorkspaceSnapshot { files, reader }
            };
            let built = engine
                .run(
                    snapshot,
                    file_map_cache_path.as_deref(),
                    on_hook_settled,
                    on_plugins_ready,
                )
                .await;
            Ok(EngineReply(built.map(|built| built.output())))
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
        *engine.watch.on_status.lock().unwrap() = Some(on_status);
        if engine.watch.started.swap(true, Ordering::SeqCst) {
            return Ok(());
        }
        let observed = Arc::downgrade(&engine);
        self.observe_changes(Some(Arc::new(move || {
            if let Some(engine) = observed.upgrade() {
                engine.invalidate();
            }
        })));
        engine.invalidate();
        napi::bindgen_prelude::spawn(engine.recompute(self.snapshotter(), file_map_cache_path));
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
        if !engine.watch.started.load(Ordering::SeqCst) {
            return Err(Error::from_reason("The project graph is not watched"));
        }
        let promise = env.spawn_future(async move {
            loop {
                let settled = engine.watch.settled.notified();
                if engine.watch.stopped.load(Ordering::SeqCst) {
                    return Err(Error::from_reason("The project graph engine was disposed"));
                }
                let generation = engine.watch.generation.load(Ordering::SeqCst);
                let finished = engine.watch.finished.lock().unwrap().clone();
                if let Some(finished) = finished.filter(|f| f.generation == generation) {
                    return Ok(EngineReply(match &finished.result {
                        Ok(built) => Ok(ProjectGraphRevision {
                            revision: finished.revision,
                            build: (known_revision != Some(finished.revision))
                                .then(|| built.output()),
                        }),
                        Err(error) => Err(error.clone()),
                    }));
                }
                settled.await;
            }
        })?;
        Ok(unsafe { static_promise(promise) })
    }

    /// The generation of the files the watched graph is being built for:
    /// bumped by every change, and reached by `projectGraph`.
    #[napi]
    pub fn project_graph_generation(&self) -> u32 {
        self.graph_engine()
            .map_or(0, |engine| engine.watch.generation.load(Ordering::SeqCst))
    }

    /// Marks the watched graph stale for a change outside the files, such as
    /// the environment plugins run in.
    #[napi]
    pub fn invalidate_project_graph(&self) {
        if let Some(engine) = self.graph_engine()
            && engine.watch.started.load(Ordering::SeqCst)
        {
            engine.watch.forced.store(true, Ordering::SeqCst);
            engine.invalidate();
        }
    }

    /// Rebuilds the watched graph when it failed for the files as of now,
    /// since the cause may be outside them. A rebuild already due is left be.
    #[napi]
    pub fn retry_project_graph(&self) {
        let failed = self.graph_engine().is_some_and(|engine| {
            let generation = engine.watch.generation.load(Ordering::SeqCst);
            let finished = engine.watch.finished.lock().unwrap();
            finished.as_ref().is_some_and(|f| {
                f.generation == generation
                    && f.result.as_ref().map_or(true, |built| built.has_errors())
            })
        });
        if failed {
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
            Ok(engine.registry.set_worker_env(worker_env, spawn_env).await)
        })?;
        Ok(unsafe { static_promise(promise) })
    }

    /// Stops the engine's recompute and plugin workers.
    #[napi]
    pub fn dispose_project_graph(&self) {
        if let Some(engine) = self.set_graph_engine(None) {
            self.stop_engine(engine);
        }
    }
}

impl WorkspaceContext {
    /// The engine, for a call on the JS thread: the socket directory its
    /// workers use comes from the environment, which only that thread may read.
    fn configured_engine(&self) -> Result<Arc<GraphEngine>> {
        let engine = self
            .graph_engine()
            .ok_or_else(|| Error::from_reason("The project graph engine is not configured"))?;
        engine
            .registry
            .set_sockets(plugin_sockets(&self.workspace_root()));
        Ok(engine)
    }

    fn stop_engine(&self, engine: Arc<GraphEngine>) {
        if engine.watch.started.load(Ordering::SeqCst) {
            self.observe_changes(None);
        }
        engine.watch.stopped.store(true, Ordering::SeqCst);
        engine.watch.wake.notify_one();
        engine.watch.settled.notify_waiters();
        napi::bindgen_prelude::spawn(async move { engine.registry.dispose().await });
    }
}

/// Whether two sorted file lists hold the same paths with the same hashes.
fn same_files(a: &[FileData], b: &[FileData]) -> bool {
    a.len() == b.len()
        && a.iter()
            .zip(b)
            .all(|(a, b)| a.file == b.file && a.hash == b.hash)
}

/// # Safety
/// The promise is a GC-managed JS value that outlives the frame it was made in.
unsafe fn static_promise<T>(promise: PromiseRaw<'_, T>) -> PromiseRaw<'static, T> {
    unsafe { std::mem::transmute::<PromiseRaw<'_, T>, PromiseRaw<'static, T>>(promise) }
}
