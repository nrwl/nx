//! The graph engine's JS face: a `WorkspaceContext` is configured with the
//! JS callbacks the engine needs, then builds the graph from its own files.

use napi::bindgen_prelude::*;
use napi::threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode};
use std::sync::Arc;

use super::build::{build, diff_files};
use super::registry::{OnSpawned, PluginRegistry, PluginResolution, ResolvedPlugin};
use crate::native::ipc::js::Js;
use crate::native::plugins::isolation::napi::{
    HostLimits, PluginWorkerLog, PluginWorkerOutput, Weak, host_hooks,
};
use crate::native::project_graph::assemble::cache::read_file_map_cache;
use crate::native::project_graph::assemble::napi::{
    HookSettledCallback, NativeGraphInput, NativeProjectGraphBuild, ResolveExecutorsCallback,
    build_output, executor_resolver, hook_settled_handler,
};
use crate::native::project_graph::assemble::pipeline::{
    GraphState, PreviousBuild, WorkspaceSnapshot,
};
use crate::native::types::FileData;
use crate::native::workspace::context::WorkspaceContext;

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

/// A plugin worker a host started.
#[napi(object, object_from_js = false)]
pub struct SpawnedPluginWorker {
    pub pid: u32,
    pub name: String,
    pub index: Option<u32>,
}

/// What a context builds its graph with.
pub struct GraphEngine {
    registry: PluginRegistry,
    read_inputs: Arc<ReadInputsCallback>,
    resolve_executors: Arc<ResolveExecutorsCallback>,
    last: std::sync::Mutex<Option<LastBuild>>,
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
            ts_arg_type = "(resolution: { plugins: import('../config/nx-json').PluginConfiguration[]; projects: Record<string, import('../config/workspace-json-project-json').ProjectConfiguration> }) => Promise<ResolvedPlugin[]>"
        )]
        resolve_plugins: ResolvePluginsCallback,
        #[napi(
            ts_arg_type = "(lookup: { executors: string[]; projects: Record<string, import('../config/workspace-json-project-json').ProjectConfiguration> }) => Promise<Record<string, boolean>>"
        )]
        resolve_executors: ResolveExecutorsCallback,
        #[napi(ts_arg_type = "(log: PluginWorkerLog) => void")] on_log: Option<
            Weak<PluginWorkerLog>,
        >,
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
                host_hooks(on_log, on_output, None),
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
                HostLimits::from_env(),
            ),
            read_inputs: Arc::new(read_inputs),
            resolve_executors: Arc::new(resolve_executors),
            last: std::sync::Mutex::new(None),
        };
        if let Some(previous) = self.set_graph_engine(Some(Arc::new(engine))) {
            napi::bindgen_prelude::spawn(async move { previous.registry.dispose().await });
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
    ) -> Result<PromiseRaw<'static, NativeProjectGraphBuild>> {
        let engine = self
            .graph_engine()
            .ok_or_else(|| Error::from_reason("The project graph engine is not configured"))?;
        let (files, reader) = self.snapshot();
        let promise = env.spawn_future(async move {
            let input = engine
                .read_inputs
                .call_async(())
                .await
                .map_err(|e| Error::from_reason(e.to_string()))?
                .await?
                .0;
            let on_settled = hook_settled_handler(on_hook_settled.map(Arc::new));
            let resolve = executor_resolver(Arc::clone(&engine.resolve_executors));
            let ready = on_plugins_ready.map(Arc::new);
            let last = engine.last.lock().unwrap().clone();
            let previous = match last {
                Some(last) => PreviousBuild {
                    changes: Some(diff_files(&last.files, &files)),
                    state: Some(last.state),
                    cache: None,
                },
                None => PreviousBuild {
                    cache: file_map_cache_path
                        .and_then(|path| read_file_map_cache(std::path::Path::new(&path)))
                        .map(Arc::new),
                    ..Default::default()
                },
            };
            let built = build(
                &engine.registry,
                input,
                WorkspaceSnapshot { files, reader },
                previous,
                &resolve,
                &on_settled,
                &|plugins| {
                    if let Some(ready) = &ready {
                        ready.call(
                            plugins
                                .iter()
                                .map(|plugin| GraphPluginInfo {
                                    name: plugin.name.clone(),
                                    create_nodes_pattern: plugin.create_nodes_pattern.clone(),
                                    has_create_dependencies: plugin.has_create_dependencies,
                                    has_create_metadata: plugin.has_create_metadata,
                                    has_pre_tasks_execution: plugin.has_pre_tasks_execution,
                                    has_post_tasks_execution: plugin.has_post_tasks_execution,
                                })
                                .collect(),
                            ThreadsafeFunctionCallMode::NonBlocking,
                        );
                    }
                },
            )
            .await
            .map_err(|e| Error::from_reason(e.to_string()))?;
            if let Some(state) = &built.outcome.state {
                *engine.last.lock().unwrap() = Some(LastBuild {
                    state: Arc::clone(state),
                    files: Arc::clone(&built.outcome.file_references.all_workspace_files),
                });
            }
            Ok(build_output(built.outcome))
        })?;
        // SAFETY: the promise is a GC-managed JS value that outlives this frame.
        Ok(unsafe {
            std::mem::transmute::<
                PromiseRaw<'_, NativeProjectGraphBuild>,
                PromiseRaw<'static, NativeProjectGraphBuild>,
            >(promise)
        })
    }

    /// Forgets the last build, so the next one starts from the file map cache
    /// on disk instead of updating it.
    #[napi]
    pub fn reset_project_graph(&self) {
        if let Some(engine) = self.graph_engine() {
            *engine.last.lock().unwrap() = None;
        }
    }

    /// Stops the engine's plugin workers.
    #[napi]
    pub fn dispose_project_graph(&self) {
        if let Some(engine) = self.set_graph_engine(None) {
            napi::bindgen_prelude::spawn(async move { engine.registry.dispose().await });
        }
    }
}
