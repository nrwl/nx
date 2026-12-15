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

use super::cache::{
    CacheInputs, FileMapCache, hash_lock_files, read_file_map_cache, write_file_map_cache,
};
use super::output::{GraphOutput, NativeGraphOutput};
use super::pipeline::{
    FileChanges, GraphState, PipelineInput, PipelineOutcome, PipelinePlugin, PreviousBuild,
    WorkspaceFileReferences, WorkspaceSnapshot, build_project_graph_from_plugins,
};
use super::prefetch::NativeCreateNodesPrefetch;
use super::{GraphError, GraphHook, GraphPlugin, PluginFailure, file_map_from_workspace};
use crate::native::ipc::js::Js;
use crate::native::ipc::value::DaemonValue;
use crate::native::models::graph::{FileMap, ProjectGraph};
use crate::native::models::nx_json::NxJsonConfiguration;
use crate::native::models::plugins::{
    CreateDependenciesContext, CreateMetadataContext, ProjectsMetadata, RawProjectGraphDependency,
};
use crate::native::models::plugins::{CreateNodesContext, CreateNodesResult};
use crate::native::models::project::ProjectConfiguration;
use crate::native::plugins::isolation::error::Failure;
use crate::native::plugins::isolation::host::PluginHost;
use crate::native::plugins::isolation::napi::NativePluginWorkerHost;
use crate::native::profiler;
use crate::native::project_graph::configuration::create_nodes::{
    CreateNodesFailure, NodesPlugin, NodesPluginRun,
};
use crate::native::project_graph::configuration::merge::{ConfigurationError, MergeCause};
use crate::native::project_graph::configuration::target_normalization::ProjectConfigurationError;
use crate::native::project_graph::core_plugins::{
    CoreContext, CoreNodesPlugin, CorePlugin, PackageJsonEnvironment,
};
use crate::native::types::FileData as WorkspaceFileData;
use crate::native::workspace::context::WorkspaceContext;
use crate::native::workspace::types::NxWorkspaceFilesExternals;
use crate::native::workspace::types::ProjectFiles;
use indexmap::IndexMap;
use std::collections::HashMap;

pub type NativeFileMapCache = Arc<FileMapCache>;

/// A plugin as the graph build calls it, besides its host.
#[napi(object, object_to_js = false)]
pub struct NativeGraphPlugin {
    pub name: String,
    /// Its position in nx.json `plugins`; unset for default plugins.
    pub index: Option<u32>,
    /// Default plugins merge after nx.json's plugins and target defaults.
    pub is_default: bool,
    /// The config files its createNodes pattern matched; unset when it has
    /// no createNodes.
    pub create_nodes_files: Option<Vec<String>>,
    /// Results computed earlier for those files, which stand in for running
    /// createNodes again.
    #[napi(
        ts_type = "Array<readonly [plugin: string, file: string, result: import('../project-graph/plugins/public-api').CreateNodesResult]>"
    )]
    pub held_create_nodes: Option<Js<Vec<(String, String, CreateNodesResult)>>>,
    pub has_create_dependencies: bool,
    pub has_create_metadata: bool,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeGraphInput {
    pub(crate) nx_json: NxJsonConfiguration,
    pub(crate) workspace_root: String,
    pub(crate) cache_inputs: CacheInputs,
    /// The lock files whose hashes `cache_inputs.lock_file_hash` combines.
    pub(crate) lock_files: Vec<String>,
    /// What the package.json core plugin reads from the environment.
    pub(crate) package_json: PackageJsonEnvironment,
}

/// Files changed since the build whose state is passed along.
#[napi(object, object_to_js = false)]
pub struct NativeFileChanges {
    pub updated_files: HashMap<String, String>,
    pub deleted_files: Vec<String>,
}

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

/// The executors normalization asks about, and the merged projects' slice
/// that locates local plugins.
#[derive(serde::Serialize)]
pub struct ExecutorLookup {
    executors: Vec<String>,
    projects: IndexMap<String, ProjectConfiguration>,
}

/// Answers whether each executor's schema says it is `continuous`.
pub(crate) type ResolveExecutorsCallback = ThreadsafeFunction<
    Js<ExecutorLookup>,
    Promise<HashMap<String, bool>>,
    Js<ExecutorLookup>,
    Status,
    false,
    false,
>;

pub type NativeGraphState = Arc<GraphState>;

#[napi(object, object_from_js = false)]
pub struct NativeProjectGraphBuild {
    #[napi(ts_type = "import('../config/project-graph').ProjectGraph")]
    pub project_graph: Js<Arc<ProjectGraph>>,
    /// The source maps and serialized graph, for `readNativeSourceMaps`,
    /// `serializeNativeGraph` and `writeNativeGraphCache`.
    #[napi(ts_type = "ExternalObject<NativeGraphOutput>")]
    pub output: External<NativeGraphOutput>,
    pub file_references: NxWorkspaceFilesExternals,
    /// What the next build of a daemon starts from; only a build without
    /// errors has one.
    #[napi(ts_type = "ExternalObject<NativeGraphState>")]
    pub state: Option<External<NativeGraphState>>,
    /// The file map cache to persist; only a build without errors has one.
    #[napi(ts_type = "ExternalObject<NativeFileMapCache>")]
    pub file_map_cache: Option<External<NativeFileMapCache>>,
    #[napi(
        ts_type = "Array<import('../project-graph/build-project-graph-native').NativeConfigurationError>"
    )]
    pub configuration_errors: Js<Arc<Vec<ConfigurationErrorOutput>>>,
    #[napi(
        ts_type = "Array<import('../project-graph/build-project-graph-native').NativeProjectGraphError>"
    )]
    pub errors: Js<Arc<Vec<ErrorOutput>>>,
}

/// Builds the project graph from the plugins up: createNodes, merging
/// project configurations, workspace files and assembly, with every plugin
/// hosted by the Rust plugin host. `hosts[i]` serves `plugins[i]`.
#[napi(ts_return_type = "Promise<NativeProjectGraphBuild>")]
#[allow(clippy::too_many_arguments)]
pub fn build_project_graph_native(
    env: Env,
    #[napi(
        ts_arg_type = "import('../project-graph/build-project-graph-native').NativeProjectGraphBuildInput"
    )]
    input: Js<NativeGraphInput>,
    context: &WorkspaceContext,
    hosts: Vec<Option<ClassInstance<'_, NativePluginWorkerHost>>>,
    plugins: Vec<NativeGraphPlugin>,
    // `prefetches[i]`, when set, is `plugins[i]`'s createNodes call already
    // under way for its `createNodesFiles`.
    prefetches: Vec<Option<ClassInstance<'_, NativeCreateNodesPrefetch>>>,
    #[napi(ts_arg_type = "ExternalObject<NativeGraphState> | null")] previous: Option<
        &External<NativeGraphState>,
    >,
    changes: Option<NativeFileChanges>,
    #[napi(ts_arg_type = "ExternalObject<NativeFileMapCache> | null")] previous_cache: Option<
        &External<NativeFileMapCache>,
    >,
    #[napi(
        ts_arg_type = "(lookup: { executors: string[]; projects: Record<string, import('../config/workspace-json-project-json').ProjectConfiguration> }) => Promise<Record<string, boolean>>"
    )]
    resolve_executors: ResolveExecutorsCallback,
    #[napi(ts_arg_type = "(settled: GraphHookSettled) => void")] on_hook_settled: Option<
        HookSettledCallback,
    >,
) -> Result<PromiseRaw<'static, NativeProjectGraphBuild>> {
    if hosts.len() != plugins.len() || prefetches.len() != plugins.len() {
        return Err(Error::from_reason(
            "Each plugin needs exactly one plugin host",
        ));
    }
    let input = input.0;
    let nodes_context = Arc::new(CreateNodesContext {
        nx_json_configuration: input.nx_json.clone(),
        workspace_root: input.workspace_root.clone(),
    });
    let core_context = Arc::new(CoreContext {
        workspace_root: std::path::PathBuf::from(&input.workspace_root),
        nx_json: input.nx_json.clone(),
        package_json: input.package_json.clone(),
    });
    let pipeline_plugins = hosts
        .iter()
        .zip(plugins)
        .zip(prefetches)
        .map(|((host, plugin), prefetch)| {
            // A plugin without a host is one of Nx's core plugins, run here.
            let Some(host) = host else {
                let core = CorePlugin::from_name(&plugin.name).ok_or_else(|| {
                    Error::from_reason(format!("\"{}\" has no plugin host", plugin.name))
                })?;
                return Ok(PipelinePlugin {
                    nodes: plugin
                        .create_nodes_files
                        .map(|config_files| NodesPluginRun {
                            plugin: Arc::new(CoreNodesPlugin {
                                plugin: core,
                                context: Arc::clone(&core_context),
                            }),
                            config_files,
                            held: plugin.held_create_nodes.map(|held| held.0),
                        }),
                    graph: Arc::new(CoreGraphPlugin(core)),
                    is_default: plugin.is_default,
                });
            };
            let host = host.plugin_host();
            let nodes = plugin.create_nodes_files.map(|config_files| {
                let hosted: Arc<dyn NodesPlugin> = Arc::new(HostedNodes {
                    host: host.clone(),
                    name: plugin.name.clone(),
                    index: plugin.index,
                    context: Arc::clone(&nodes_context),
                });
                NodesPluginRun {
                    plugin: match &prefetch {
                        Some(prefetch) => prefetch.nodes_plugin(hosted),
                        None => hosted,
                    },
                    config_files,
                    held: plugin.held_create_nodes.map(|held| held.0),
                }
            });
            Ok(PipelinePlugin {
                nodes,
                graph: Arc::new(HostedPlugin {
                    host,
                    name: plugin.name,
                    has_create_dependencies: plugin.has_create_dependencies,
                    has_create_metadata: plugin.has_create_metadata,
                }),
                is_default: plugin.is_default,
            })
        })
        .collect::<Result<Vec<PipelinePlugin>>>()?;
    let (files, reader) = context.snapshot();
    let mut input = input;
    input.cache_inputs.lock_file_hash = hash_lock_files(&files, &input.lock_files)?;
    let previous = previous.map(|state| Arc::clone(state));
    let previous_cache = previous_cache.map(|cache| Arc::clone(cache));
    let changes = changes.map(|changes| FileChanges {
        updated: changes.updated_files,
        deleted: changes.deleted_files,
    });
    let resolve_executors = Arc::new(resolve_executors);

    let promise = env.spawn_future(async move {
        let on_settled = hook_settled_handler(on_hook_settled.map(Arc::new));
        let resolve = executor_resolver(resolve_executors);
        let outcome = build_project_graph_from_plugins(
            PipelineInput {
                nx_json: input.nx_json,
                workspace_root: input.workspace_root,
                cache_inputs: input.cache_inputs,
            },
            pipeline_plugins,
            WorkspaceSnapshot { files, reader },
            PreviousBuild {
                state: previous,
                changes,
                cache: previous_cache,
            },
            &resolve,
            &on_settled,
        )
        .await
        .map_err(|e| Error::from_reason(e.to_string()))?;
        Ok(build_output(outcome))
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

/// Reports each settled plugin hook to JS, and records createNodes as a
/// native span; the JS side measures the other hooks per plugin.
pub(crate) fn hook_settled_handler(
    callback: Option<Arc<HookSettledCallback>>,
) -> impl Fn(GraphHook, &str, std::time::Duration) + Send + Sync {
    move |hook, plugin, duration| {
        if hook == GraphHook::CreateNodes && profiler::enabled() {
            profiler::record_ms(
                &format!("{plugin}:createNodes"),
                duration.as_secs_f64() * 1000.0,
            );
        }
        if let Some(callback) = &callback {
            callback.call(
                GraphHookSettled {
                    hook: match hook {
                        GraphHook::CreateNodes => "createNodes",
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

/// A pipeline outcome as JS receives it.
pub(crate) fn build_output(outcome: PipelineOutcome) -> NativeProjectGraphBuild {
    BuiltGraph::from(outcome).output()
}

/// A finished build, which any number of callers can read.
pub(crate) struct BuiltGraph {
    graph: Arc<ProjectGraph>,
    output: Arc<GraphOutput>,
    file_references: WorkspaceFileReferences,
    state: Option<Arc<GraphState>>,
    configuration_errors: Arc<Vec<ConfigurationErrorOutput>>,
    errors: Arc<Vec<ErrorOutput>>,
}

impl From<PipelineOutcome> for BuiltGraph {
    fn from(outcome: PipelineOutcome) -> Self {
        let graph = Arc::new(outcome.graph);
        Self {
            output: Arc::new(GraphOutput::new(
                Arc::clone(&graph),
                Arc::new(outcome.source_maps),
            )),
            graph,
            file_references: outcome.file_references,
            state: outcome.state,
            configuration_errors: Arc::new(
                outcome
                    .configuration_errors
                    .into_iter()
                    .map(ConfigurationErrorOutput::from)
                    .collect(),
            ),
            errors: Arc::new(
                outcome
                    .graph_errors
                    .into_iter()
                    .map(ErrorOutput::from)
                    .collect(),
            ),
        }
    }
}

impl BuiltGraph {
    pub(crate) fn state(&self) -> Option<&Arc<GraphState>> {
        self.state.as_ref()
    }

    pub(crate) fn files(&self) -> &Arc<Vec<WorkspaceFileData>> {
        &self.file_references.all_workspace_files
    }

    pub(crate) fn output(&self) -> NativeProjectGraphBuild {
        let files = &self.file_references;
        NativeProjectGraphBuild {
            project_graph: Js(Arc::clone(&self.graph)),
            output: External::new(Arc::clone(&self.output)),
            file_references: NxWorkspaceFilesExternals {
                project_files: External::new(Arc::clone(&files.project_files)),
                global_files: External::new(Arc::clone(&files.global_files)),
                all_workspace_files: External::new(Arc::clone(&files.all_workspace_files)),
                ignored_index: External::new(Arc::clone(&files.reader)),
            },
            file_map_cache: self
                .state
                .as_ref()
                .and_then(|state| state.file_map_cache())
                .map(External::new),
            state: self.state.clone().map(External::new),
            configuration_errors: Js(Arc::clone(&self.configuration_errors)),
            errors: Js(Arc::clone(&self.errors)),
        }
    }
}

pub(crate) struct HostedNodes {
    pub(crate) host: PluginHost,
    pub(crate) name: String,
    pub(crate) index: Option<u32>,
    pub(crate) context: Arc<CreateNodesContext>,
}

impl NodesPlugin for HostedNodes {
    fn name(&self) -> &str {
        &self.name
    }

    fn index(&self) -> Option<u32> {
        self.index
    }

    fn create_nodes(
        &self,
        config_files: Vec<String>,
    ) -> BoxFuture<
        'static,
        std::result::Result<Vec<(String, String, CreateNodesResult)>, PluginFailure>,
    > {
        let host = self.host.clone();
        let context = (*self.context).clone();
        async move {
            Ok(host
                .create_nodes(config_files, context, false)
                .await
                .map_err(failure)?
                .unwrap_or_default())
        }
        .boxed()
    }
}

/// A core plugin has no graph hooks.
pub(crate) struct CoreGraphPlugin(pub(crate) CorePlugin);

impl GraphPlugin for CoreGraphPlugin {
    fn name(&self) -> &str {
        self.0.name()
    }

    fn has_create_dependencies(&self) -> bool {
        false
    }

    fn has_create_metadata(&self) -> bool {
        false
    }

    fn create_dependencies(
        &self,
        _: Arc<CreateDependenciesContext>,
    ) -> BoxFuture<
        'static,
        std::result::Result<Option<Vec<RawProjectGraphDependency>>, PluginFailure>,
    > {
        async { Ok(None) }.boxed()
    }

    fn create_metadata(
        &self,
        _: Arc<ProjectGraph>,
        _: CreateMetadataContext,
    ) -> BoxFuture<'static, std::result::Result<Option<ProjectsMetadata>, PluginFailure>> {
        async { Ok(None) }.boxed()
    }
}

pub(crate) struct HostedPlugin {
    pub(crate) host: PluginHost,
    pub(crate) name: String,
    pub(crate) has_create_dependencies: bool,
    pub(crate) has_create_metadata: bool,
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
        context: Arc<CreateDependenciesContext>,
    ) -> BoxFuture<
        'static,
        std::result::Result<Option<Vec<RawProjectGraphDependency>>, PluginFailure>,
    > {
        let host = self.host.clone();
        async move { host.create_dependencies(context).await.map_err(failure) }.boxed()
    }

    fn create_metadata(
        &self,
        graph: Arc<ProjectGraph>,
        context: CreateMetadataContext,
    ) -> BoxFuture<'static, std::result::Result<Option<ProjectsMetadata>, PluginFailure>> {
        let host = self.host.clone();
        async move { host.create_metadata(graph, context).await.map_err(failure) }.boxed()
    }
}

pub(crate) fn failure(failure: Failure) -> PluginFailure {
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

/// A `ProjectConfigurationsError` entry, as TS rebuilds its class.
#[derive(Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum ConfigurationErrorOutput {
    #[serde(rename_all = "camelCase")]
    CreateNodes {
        plugin_name: String,
        plugin_index: Option<u32>,
        cause: CauseOutput,
    },
    #[serde(rename_all = "camelCase")]
    MergeNodes {
        file: String,
        plugin_name: String,
        plugin_index: Option<u32>,
        cause: MergeCauseOutput,
    },
    #[serde(rename_all = "camelCase")]
    ProjectsWithNoName {
        project_roots: Vec<String>,
        /// Name to root.
        projects: IndexMap<String, String>,
    },
    #[serde(rename_all = "camelCase")]
    MultipleProjectsWithSameName {
        conflicts: Vec<(String, Vec<String>)>,
        /// Name to root.
        projects: IndexMap<String, String>,
        worktree_advice: Option<WorktreeAdviceOutput>,
    },
    WorkspaceValidity {
        message: String,
    },
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeCauseOutput {
    name: String,
    message: String,
    nx_prefixed: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeAdviceOutput {
    ignore_targets: Vec<String>,
    explains_all_conflicts: bool,
}

impl From<ConfigurationError> for ConfigurationErrorOutput {
    fn from(error: ConfigurationError) -> Self {
        match error {
            ConfigurationError::CreateNodes(CreateNodesFailure {
                plugin_name,
                plugin_index,
                cause,
            }) => Self::CreateNodes {
                plugin_name,
                plugin_index,
                cause: cause.into(),
            },
            ConfigurationError::MergeNodes {
                file,
                plugin_name,
                plugin_index,
                cause:
                    MergeCause {
                        name,
                        message,
                        nx_prefixed,
                    },
            } => Self::MergeNodes {
                file,
                plugin_name,
                plugin_index,
                cause: MergeCauseOutput {
                    name,
                    message,
                    nx_prefixed,
                },
            },
            ConfigurationError::Project(ProjectConfigurationError::ProjectsWithNoName(error)) => {
                Self::ProjectsWithNoName {
                    project_roots: error.project_roots,
                    projects: error.projects,
                }
            }
            ConfigurationError::Project(
                ProjectConfigurationError::MultipleProjectsWithSameName(error),
            ) => Self::MultipleProjectsWithSameName {
                conflicts: error.conflicts.into_iter().collect(),
                projects: error.projects,
                worktree_advice: error.worktree_advice.map(|advice| WorktreeAdviceOutput {
                    ignore_targets: advice.ignore_targets,
                    explains_all_conflicts: advice.explains_all_conflicts,
                }),
            },
            ConfigurationError::Project(ProjectConfigurationError::WorkspaceValidity(error)) => {
                Self::WorkspaceValidity {
                    message: error.message,
                }
            }
        }
    }
}
