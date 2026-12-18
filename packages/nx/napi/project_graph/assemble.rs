//! The JS face of the project graph assembler. The file-map cache stays in
//! Rust behind a `NativeFileMapCache` handle, so the daemon can carry it from
//! one build to the next without copying it into JS.

use futures::FutureExt;
use futures::future::BoxFuture;
use napi::bindgen_prelude::*;
use napi::threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode};
use serde::Serialize;
use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;

use indexmap::IndexMap;
use nx_core::config::project::ProjectConfiguration;
use nx_core::project_graph::ProjectGraph;
use nx_core::project_graph::assemble::GraphHook;
use nx_core::project_graph::assemble::built::{
    BuiltGraph, ConfigurationErrorOutput, ErrorOutput, ExecutorLookup, record_hook,
};
use nx_core::project_graph::assemble::cache::{
    FileMapCache, read_file_map_cache, write_file_map_cache,
};
use nx_core::project_graph::assemble::file_map_from_workspace;
use nx_core::project_graph::assemble::output::{
    GraphCachePaths, NativeGraphOutput, write_graph_cache,
};
use nx_core::project_graph::configuration::source_maps::ConfigurationSourceMaps;
use nx_core::project_graph::file_map::FileMap;
use nx_core::types::FileData as WorkspaceFileData;
use nx_core::workspace::types::ProjectFiles;

use crate::ipc::js::Js;
use crate::workspace::types::NxWorkspaceFilesExternals;

pub type NativeFileMapCache = Arc<FileMapCache>;

#[napi(object, object_from_js = false)]
pub struct GraphHookSettled {
    /// `createNodes`, `createDependencies` or `createMetadata`.
    pub hook: String,
    pub plugin: String,
    pub duration_ms: f64,
}

/// Strong: the build is waiting on the hooks it reports.
pub(crate) type HookSettledCallback =
    ThreadsafeFunction<GraphHookSettled, Unknown<'static>, GraphHookSettled, Status, false, false>;

/// Answers whether each executor's schema says it is `continuous`.
pub(crate) type ResolveExecutorsCallback = ThreadsafeFunction<
    Js<ExecutorLookup>,
    Promise<HashMap<String, bool>>,
    Js<ExecutorLookup>,
    Status,
    false,
    false,
>;

/// A value shared with the build that converts to JS without a copy.
pub struct Shared<T>(pub Arc<T>);

impl<T: Serialize> Serialize for Shared<T> {
    fn serialize<S: serde::Serializer>(
        &self,
        serializer: S,
    ) -> std::result::Result<S::Ok, S::Error> {
        T::serialize(&self.0, serializer)
    }
}

#[napi(object, object_from_js = false)]
pub struct NativeProjectGraphBuild {
    #[napi(ts_type = "import('../config/project-graph').ProjectGraph")]
    pub project_graph: Js<Shared<ProjectGraph>>,
    /// The source maps and serialized graph, for `readNativeSourceMaps`,
    /// `serializeNativeGraph` and `writeNativeGraphCache`.
    #[napi(ts_type = "ExternalObject<NativeGraphOutput>")]
    pub output: External<NativeGraphOutput>,
    pub file_references: NxWorkspaceFilesExternals,
    /// The file map cache to persist; only a build without errors has one.
    #[napi(ts_type = "ExternalObject<NativeFileMapCache>")]
    pub file_map_cache: Option<External<NativeFileMapCache>>,
    #[napi(
        ts_type = "Array<import('../project-graph/build-project-graph-native').NativeConfigurationError>"
    )]
    pub configuration_errors: Js<Shared<Vec<ConfigurationErrorOutput>>>,
    #[napi(
        ts_type = "Array<import('../project-graph/build-project-graph-native').NativeProjectGraphError>"
    )]
    pub errors: Js<Shared<Vec<ErrorOutput>>>,
}

/// The JS file map of a workspace context's files, for callers that still
/// read `getFileMap().fileMap`. Its files carry no `deps`.
#[napi(ts_return_type = "import('../config/project-graph').FileMap")]
pub fn read_workspace_file_map(
    #[napi(ts_arg_type = "ExternalObject<Record<string, Array<FileData>>>")]
    project_files: &External<Arc<ProjectFiles>>,
    #[napi(ts_arg_type = "ExternalObject<Array<FileData>>")] global_files: &External<
        Arc<Vec<WorkspaceFileData>>,
    >,
) -> Js<FileMap> {
    Js(file_map_from_workspace(project_files, global_files))
}

/// `null` when the file is missing or unreadable.
#[napi(ts_return_type = "ExternalObject<NativeFileMapCache> | null")]
pub fn read_native_file_map_cache(path: String) -> Option<External<NativeFileMapCache>> {
    read_file_map_cache(Path::new(&path)).map(|cache| External::new(Arc::new(cache)))
}

#[napi]
pub fn write_native_file_map_cache(
    #[napi(ts_arg_type = "ExternalObject<NativeFileMapCache>")] cache: &External<
        NativeFileMapCache,
    >,
    path: String,
) -> anyhow::Result<()> {
    write_file_map_cache(cache, Path::new(&path))
}

/// Reports each settled plugin hook to JS, and records createNodes as a
/// native span; the JS side measures the other hooks per plugin.
pub(crate) fn hook_settled_handler(
    callback: Option<Arc<HookSettledCallback>>,
) -> impl Fn(GraphHook, &str, std::time::Duration) + Send + Sync {
    move |hook, plugin, duration| {
        record_hook(hook, plugin, duration);
        if let Some(callback) = &callback {
            callback.call(
                GraphHookSettled {
                    hook: hook.name().into(),
                    plugin: plugin.into(),
                    duration_ms: duration.as_secs_f64() * 1000.0,
                },
                ThreadsafeFunctionCallMode::NonBlocking,
            );
        }
    }
}

/// Asks JS whether each executor is `continuous`.
pub(crate) fn executor_resolver(
    callback: Arc<ResolveExecutorsCallback>,
) -> impl Fn(
    Vec<String>,
    IndexMap<String, ProjectConfiguration>,
) -> BoxFuture<'static, anyhow::Result<HashMap<String, bool>>>
+ Send
+ Sync {
    move |executors, projects| {
        let callback = Arc::clone(&callback);
        async move {
            let answers = callback
                .call_async(Js(ExecutorLookup {
                    executors,
                    projects,
                }))
                .await
                .map_err(|e| anyhow::anyhow!(e.to_string()))?
                .await
                .map_err(|e| anyhow::anyhow!(e.to_string()))?;
            Ok(answers)
        }
        .boxed()
    }
}

/// A finished build as JS receives it.
pub(crate) fn project_graph_build(built: &BuiltGraph) -> NativeProjectGraphBuild {
    let files = built.file_references();
    NativeProjectGraphBuild {
        project_graph: Js(Shared(Arc::clone(built.graph()))),
        output: External::new(Arc::clone(built.output())),
        file_references: NxWorkspaceFilesExternals {
            project_files: External::new(Arc::clone(&files.project_files)),
            global_files: External::new(Arc::clone(&files.global_files)),
            all_workspace_files: External::new(Arc::clone(&files.all_workspace_files)),
            ignored_index: External::new(Arc::clone(&files.reader)),
        },
        file_map_cache: built
            .state()
            .and_then(|state| state.file_map_cache())
            .map(External::new),
        configuration_errors: Js(Shared(Arc::clone(built.configuration_errors()))),
        errors: Js(Shared(Arc::clone(built.errors()))),
    }
}

#[napi(
    ts_return_type = "import('../project-graph/utils/project-configuration/source-maps').ConfigurationSourceMaps"
)]
pub fn read_native_source_maps(
    #[napi(ts_arg_type = "ExternalObject<NativeGraphOutput>")] output: &External<NativeGraphOutput>,
) -> Js<Shared<ConfigurationSourceMaps>> {
    Js(Shared(Arc::clone(output.source_maps())))
}

#[napi(object, object_from_js = false)]
pub struct NativeSerializedGraph {
    pub project_graph: String,
    pub source_maps: String,
}

/// The graph and source maps as `JSON.stringify` would write them.
#[napi]
pub fn serialize_native_graph(
    #[napi(ts_arg_type = "ExternalObject<NativeGraphOutput>")] output: &External<NativeGraphOutput>,
) -> Result<NativeSerializedGraph> {
    let serialized = output.serialized().map_err(Error::from_reason)?;
    Ok(NativeSerializedGraph {
        project_graph: serialized.project_graph.clone(),
        source_maps: serialized.source_maps.clone(),
    })
}

#[napi(object)]
pub struct NativeGraphCachePaths {
    pub project_graph: String,
    pub source_maps: String,
    pub file_map: String,
}

pub struct WriteGraphCache {
    output: NativeGraphOutput,
    file_map_cache: Option<Arc<FileMapCache>>,
    paths: GraphCachePaths,
    computed_at: i64,
}

impl Task for WriteGraphCache {
    type Output = ();
    type JsValue = ();

    fn compute(&mut self) -> Result<()> {
        write_graph_cache(
            &self.output,
            self.file_map_cache.as_deref(),
            &self.paths,
            self.computed_at,
        )
        .map_err(|e| Error::from_reason(e.to_string()))
    }

    fn resolve(&mut self, _env: Env, _output: ()) -> Result<()> {
        Ok(())
    }
}

/// Writes the graph cache files from the serialized graph, off the JS
/// thread. The file map is written only when a cache is given.
#[napi(ts_return_type = "Promise<void>")]
pub fn write_native_graph_cache(
    #[napi(ts_arg_type = "ExternalObject<NativeGraphOutput>")] output: &External<NativeGraphOutput>,
    #[napi(ts_arg_type = "ExternalObject<NativeFileMapCache> | null")] file_map_cache: Option<
        &External<Arc<FileMapCache>>,
    >,
    paths: NativeGraphCachePaths,
    computed_at: i64,
) -> AsyncTask<WriteGraphCache> {
    AsyncTask::new(WriteGraphCache {
        output: Arc::clone(output),
        file_map_cache: file_map_cache.map(|cache| Arc::clone(cache)),
        paths: GraphCachePaths {
            project_graph: paths.project_graph,
            source_maps: paths.source_maps,
            file_map: paths.file_map,
        },
        computed_at,
    })
}
