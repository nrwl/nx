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

use super::cache::{CacheInputs, FileMapCache, read_file_map_cache, write_file_map_cache};
use super::output::{GraphOutput, NativeGraphOutput};
use super::pipeline::{GraphState, PipelineOutcome, WorkspaceFileReferences};
use super::{GraphError, GraphHook, GraphPlugin, PluginFailure, file_map_from_workspace};
use crate::native::config::nx_json::NxJsonConfiguration;
use crate::native::config::project::ProjectConfiguration;
use crate::native::ipc::js::Js;
use crate::native::ipc::relayed::Relayed;
use crate::native::ipc::value::DaemonValue;
use crate::native::plugins::isolation::client::IsolatedPluginClient;
use crate::native::plugins::isolation::error::Failure;
use crate::native::plugins::public_api::{
    CreateDependenciesContext, CreateMetadataContext, ProjectsMetadata, RawProjectGraphDependency,
};
use crate::native::plugins::public_api::{CreateNodesContext, CreateNodesResult};
use crate::native::profiler;
use crate::native::project_graph::ProjectGraph;
use crate::native::project_graph::configuration::create_nodes::{
    CreateNodesFailure, NodesPlugin, read_results,
};
use crate::native::project_graph::configuration::merge::{ConfigurationError, MergeCause};
use crate::native::project_graph::configuration::target_normalization::ProjectConfigurationError;
use crate::native::project_graph::core_plugins::{CorePlugin, PackageJsonEnvironment};
use crate::native::project_graph::file_map::FileMap;
use crate::native::types::FileData as WorkspaceFileData;
use crate::native::workspace::types::NxWorkspaceFilesExternals;
use crate::native::workspace::types::ProjectFiles;
use indexmap::IndexMap;
use std::collections::HashMap;

pub type NativeFileMapCache = Arc<FileMapCache>;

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
    /// The paths of the default plugins that run in a worker. The workspace's
    /// files decide which apply.
    pub(crate) default_plugins: Vec<String>,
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
            project_graph: Js(Shared(Arc::clone(&self.graph))),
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
            configuration_errors: Js(Shared(Arc::clone(&self.configuration_errors))),
            errors: Js(Shared(Arc::clone(&self.errors))),
        }
    }
}

pub(crate) struct HostedNodes {
    pub(crate) host: IsolatedPluginClient,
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
            read_results(
                host.create_nodes(config_files, context, false)
                    .await
                    .map_err(failure)?
                    .unwrap_or_default(),
            )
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
        std::result::Result<Option<Relayed<Vec<RawProjectGraphDependency>>>, PluginFailure>,
    > {
        async { Ok(None) }.boxed()
    }

    fn create_metadata(
        &self,
        _: Arc<Relayed<ProjectGraph>>,
        _: CreateMetadataContext,
    ) -> BoxFuture<'static, std::result::Result<Option<Relayed<ProjectsMetadata>>, PluginFailure>>
    {
        async { Ok(None) }.boxed()
    }
}

pub(crate) struct HostedPlugin {
    pub(crate) host: IsolatedPluginClient,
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
        std::result::Result<Option<Relayed<Vec<RawProjectGraphDependency>>>, PluginFailure>,
    > {
        let host = self.host.clone();
        async move { host.create_dependencies(context).await.map_err(failure) }.boxed()
    }

    fn create_metadata(
        &self,
        graph: Arc<Relayed<ProjectGraph>>,
        context: CreateMetadataContext,
    ) -> BoxFuture<'static, std::result::Result<Option<Relayed<ProjectsMetadata>>, PluginFailure>>
    {
        let host = self.host.clone();
        async move { host.create_metadata(graph, context).await.map_err(failure) }.boxed()
    }
}

pub(crate) fn failure(failure: Failure) -> PluginFailure {
    match failure {
        Failure::Worker(value) => PluginFailure::Thrown(value),
        Failure::Client(error) => PluginFailure::Host {
            code: upper_snake(&format!("{:?}", error.code())),
            message: error.to_string(),
            exit_code: error.exit().and_then(|exit| exit.code),
            signal: error.exit().and_then(|exit| exit.signal.clone()),
        },
    }
}

/// `IsolatedPluginClientErrorCode`'s JS value, from its variant name.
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
