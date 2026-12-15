//! The JS face of the project graph assembler. The file-map cache stays in
//! Rust behind a `NativeFileMapCache` handle, so the daemon can carry it from
//! one build to the next without copying it into JS.

use futures::FutureExt;
use futures::future::BoxFuture;
use napi::bindgen_prelude::*;
use napi::threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode};
use serde::Serialize;
use std::path::Path;
use std::sync::Arc;

use super::cache::{FileMapCache, read_file_map_cache, write_file_map_cache};
use super::{
    AssembleInput, GraphError, GraphHook, GraphPlugin, PluginFailure, assemble_project_graph,
    file_map_from_workspace,
};
use crate::native::ipc::js::Js;
use crate::native::ipc::value::DaemonValue;
use crate::native::models::graph::{FileMap, ProjectGraph};
use crate::native::models::plugins::{
    CreateDependenciesContext, CreateMetadataContext, ProjectsMetadata, RawProjectGraphDependency,
};
use crate::native::plugins::isolation::error::Failure;
use crate::native::plugins::isolation::host::{PluginHost, WorkerSpawn};
use crate::native::plugins::isolation::napi::{NativePluginWorkerHost, PluginWorkerSpawn};
use crate::native::types::FileData as WorkspaceFileData;
use crate::native::workspace::types::ProjectFiles;

pub type NativeFileMapCache = Arc<FileMapCache>;

/// What the assembler needs to know of a plugin besides its host.
#[napi(object, object_to_js = false)]
pub struct NativeGraphPlugin {
    pub name: String,
    pub has_create_dependencies: bool,
    pub has_create_metadata: bool,
    /// Restart the worker when it stopped before that hook. Each is a fresh
    /// spawn, since the host never reuses one.
    pub create_dependencies_spawn: PluginWorkerSpawn,
    pub create_metadata_spawn: PluginWorkerSpawn,
}

#[napi(object, object_from_js = false)]
pub struct GraphHookSettled {
    /// `createDependencies` or `createMetadata`.
    pub hook: String,
    pub plugin: String,
    pub duration_ms: f64,
}

/// Strong: the build is waiting on the hooks it reports.
type HookSettledCallback =
    ThreadsafeFunction<GraphHookSettled, Unknown<'static>, GraphHookSettled, Status, false, false>;

#[napi(object, object_from_js = false)]
pub struct NativeProjectGraphBuild {
    /// Without `externalNodes`, which the caller already holds.
    #[napi(ts_type = "Omit<import('../config/project-graph').ProjectGraph, 'externalNodes'>")]
    pub project_graph: Js<ProjectGraph>,
    /// Only a graph without errors has one.
    #[napi(ts_type = "ExternalObject<NativeFileMapCache>")]
    pub file_map_cache: Option<External<NativeFileMapCache>>,
    #[napi(
        ts_type = "Array<import('../project-graph/build-project-graph-native').NativeProjectGraphError>"
    )]
    pub errors: Js<Vec<ErrorOutput>>,
    /// `[project, key, plugin]` for each source-map entry project metadata now owns.
    #[napi(ts_type = "Array<[project: string, key: string, plugin: string]>")]
    pub source_map_updates: Js<Vec<(String, String, String)>>,
}

/// Builds the project graph with every plugin hosted by the Rust plugin host,
/// from the files a workspace context found. `hosts[i]` serves `plugins[i]`.
#[napi(ts_return_type = "Promise<NativeProjectGraphBuild>")]
#[allow(clippy::too_many_arguments)]
pub fn build_project_graph_native(
    env: Env,
    #[napi(
        ts_arg_type = "import('../project-graph/build-project-graph-native').NativeProjectGraphBuildInput"
    )]
    input: Js<AssembleInput>,
    #[napi(ts_arg_type = "ExternalObject<Record<string, Array<FileData>>> | null")]
    project_files: Option<&External<Arc<ProjectFiles>>>,
    #[napi(ts_arg_type = "ExternalObject<Array<FileData>> | null")] global_files: Option<
        &External<Arc<Vec<WorkspaceFileData>>>,
    >,
    hosts: Vec<ClassInstance<'_, NativePluginWorkerHost>>,
    plugins: Vec<NativeGraphPlugin>,
    #[napi(ts_arg_type = "ExternalObject<NativeFileMapCache> | null")] previous_cache: Option<
        &External<NativeFileMapCache>,
    >,
    #[napi(ts_arg_type = "(settled: GraphHookSettled) => void")] on_hook_settled: Option<
        HookSettledCallback,
    >,
) -> Result<PromiseRaw<'static, NativeProjectGraphBuild>> {
    if hosts.len() != plugins.len() {
        return Err(Error::from_reason(
            "Each plugin needs exactly one plugin host",
        ));
    }
    let graph_plugins: Vec<Arc<dyn GraphPlugin>> = hosts
        .iter()
        .zip(plugins)
        .map(|(host, plugin)| {
            Arc::new(HostedPlugin {
                host: host.plugin_host(),
                create_dependencies_spawn: plugin.create_dependencies_spawn.into(),
                create_metadata_spawn: plugin.create_metadata_spawn.into(),
                name: plugin.name,
                has_create_dependencies: plugin.has_create_dependencies,
                has_create_metadata: plugin.has_create_metadata,
            }) as Arc<dyn GraphPlugin>
        })
        .collect();
    let previous_cache = previous_cache.map(|cache| Arc::clone(cache));
    let project_files = project_files.map(|files| Arc::clone(files));
    let global_files = global_files.map(|files| Arc::clone(files));
    let input = input.0;

    let promise = env.spawn_future(async move {
        let file_map = file_map_from_workspace(
            project_files.as_deref().unwrap_or(&Default::default()),
            global_files
                .as_deref()
                .map(Vec::as_slice)
                .unwrap_or_default(),
        );
        let on_settled = |hook: GraphHook, plugin: &str, duration: std::time::Duration| {
            if let Some(callback) = &on_hook_settled {
                callback.call(
                    GraphHookSettled {
                        hook: match hook {
                            GraphHook::CreateDependencies => "createDependencies",
                            GraphHook::CreateMetadata => "createMetadata",
                        }
                        .into(),
                        plugin: plugin.into(),
                        duration_ms: duration.as_secs_f64() * 1000.0,
                    },
                    ThreadsafeFunctionCallMode::NonBlocking,
                );
            }
        };
        let assembled =
            assemble_project_graph(input, file_map, previous_cache, &graph_plugins, &on_settled)
                .await
                .map_err(|e| Error::from_reason(e.to_string()))?;
        let mut graph = assembled.graph;
        graph.external_nodes = None;
        Ok(NativeProjectGraphBuild {
            project_graph: Js(graph),
            file_map_cache: assembled
                .file_map_cache
                .map(|cache| External::new(Arc::new(cache))),
            errors: Js(assembled
                .errors
                .into_iter()
                .map(ErrorOutput::from)
                .collect()),
            source_map_updates: Js(assembled.source_map_updates),
        })
    })?;
    // SAFETY: the promise is a GC-managed JS value that outlives this frame.
    Ok(unsafe {
        std::mem::transmute::<
            PromiseRaw<'_, NativeProjectGraphBuild>,
            PromiseRaw<'static, NativeProjectGraphBuild>,
        >(promise)
    })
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

struct HostedPlugin {
    host: PluginHost,
    create_dependencies_spawn: WorkerSpawn,
    create_metadata_spawn: WorkerSpawn,
    name: String,
    has_create_dependencies: bool,
    has_create_metadata: bool,
}

impl GraphPlugin for HostedPlugin {
    fn name(&self) -> &str {
        &self.name
    }

    fn has_create_dependencies(&self) -> bool {
        self.has_create_dependencies
    }

    fn has_create_metadata(&self) -> bool {
        self.has_create_metadata
    }

    fn create_dependencies(
        &self,
        context: CreateDependenciesContext,
    ) -> BoxFuture<
        'static,
        std::result::Result<Option<Vec<RawProjectGraphDependency>>, PluginFailure>,
    > {
        let host = self.host.clone();
        let spawn = self.create_dependencies_spawn.clone();
        async move {
            host.create_dependencies(context, Some(spawn))
                .await
                .map_err(failure)
        }
        .boxed()
    }

    fn create_metadata(
        &self,
        graph: ProjectGraph,
        context: CreateMetadataContext,
    ) -> BoxFuture<'static, std::result::Result<Option<ProjectsMetadata>, PluginFailure>> {
        let host = self.host.clone();
        let spawn = self.create_metadata_spawn.clone();
        async move {
            host.create_metadata(graph, context, Some(spawn))
                .await
                .map_err(failure)
        }
        .boxed()
    }
}

fn failure(failure: Failure) -> PluginFailure {
    match failure {
        Failure::Worker(value) => PluginFailure::Thrown(value),
        Failure::Host(error) => PluginFailure::Host {
            code: upper_snake(&format!("{:?}", error.code())),
            message: error.to_string(),
            exit_code: error.exit().and_then(|exit| exit.code),
            signal: error.exit().and_then(|exit| exit.signal.clone()),
        },
    }
}

/// `PluginHostErrorCode`'s JS value, from its variant name.
fn upper_snake(name: &str) -> String {
    let mut out = String::with_capacity(name.len() + 8);
    for (i, c) in name.chars().enumerate() {
        if c.is_ascii_uppercase() && i > 0 {
            out.push('_');
        }
        out.push(c.to_ascii_uppercase());
    }
    out
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum ErrorOutput {
    WorkspaceValidity { message: String },
    ProcessDependencies { plugin: String, cause: CauseOutput },
    CreateMetadata { plugin: String, cause: CauseOutput },
}

#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum CauseOutput {
    /// The value the plugin threw, as the worker sent it.
    Thrown {
        value: DaemonValue,
    },
    #[serde(rename_all = "camelCase")]
    Host {
        code: String,
        message: String,
        exit_code: Option<i32>,
        signal: Option<String>,
    },
    Message {
        message: String,
    },
}

impl From<PluginFailure> for CauseOutput {
    fn from(failure: PluginFailure) -> Self {
        match failure {
            PluginFailure::Thrown(value) => Self::Thrown { value },
            PluginFailure::Host {
                code,
                message,
                exit_code,
                signal,
            } => Self::Host {
                code,
                message,
                exit_code,
                signal,
            },
            PluginFailure::Message(message) => Self::Message { message },
        }
    }
}

impl From<GraphError> for ErrorOutput {
    fn from(error: GraphError) -> Self {
        match error {
            GraphError::WorkspaceValidity(message) => Self::WorkspaceValidity { message },
            GraphError::ProcessDependencies { plugin, cause } => Self::ProcessDependencies {
                plugin,
                cause: cause.into(),
            },
            GraphError::CreateMetadata { plugin, cause } => Self::CreateMetadata {
                plugin,
                cause: cause.into(),
            },
        }
    }
}
