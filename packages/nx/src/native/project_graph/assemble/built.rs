//! What a graph build takes from JS, and what it hands back: the finished
//! graph, and its errors as TS rebuilds them.

use indexmap::IndexMap;
use serde::Serialize;
use std::sync::Arc;

use super::cache::CacheInputs;
use super::output::GraphOutput;
use super::pipeline::{GraphState, PipelineOutcome, WorkspaceFileReferences};
use super::{GraphError, GraphHook, PluginFailure};
use crate::profiler;
use crate::project_graph::configuration::create_nodes::CreateNodesFailure;
use crate::project_graph::configuration::merge::{ConfigurationError, MergeCause};
use crate::project_graph::configuration::target_normalization::ProjectConfigurationError;
use crate::project_graph::core_plugins::PackageJsonEnvironment;
use crate::types::FileData;
use nx_ipc::value::DaemonValue;
use nx_project_graph::ProjectGraph;
use nx_project_graph::config::nx_json::NxJsonConfiguration;
use nx_project_graph::config::project::ProjectConfiguration;

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeGraphInput {
    pub nx_json: NxJsonConfiguration,
    pub workspace_root: String,
    pub cache_inputs: CacheInputs,
    /// The lock files whose hashes `cache_inputs.lock_file_hash` combines.
    pub lock_files: Vec<String>,
    /// What the package.json core plugin reads from the environment.
    pub package_json: PackageJsonEnvironment,
    /// The paths of the default plugins that run in a worker. The workspace's
    /// files decide which apply.
    pub default_plugins: Vec<String>,
}

/// The executors normalization asks about, and the merged projects' slice
/// that locates local plugins.
#[derive(serde::Serialize)]
pub struct ExecutorLookup {
    pub executors: Vec<String>,
    pub projects: IndexMap<String, ProjectConfiguration>,
}

/// Records a settled createNodes as a native span; JS measures the other
/// hooks per plugin.
pub fn record_hook(hook: GraphHook, plugin: &str, duration: std::time::Duration) {
    if hook == GraphHook::CreateNodes && profiler::enabled() {
        profiler::record_ms(
            &format!("{plugin}:createNodes"),
            duration.as_secs_f64() * 1000.0,
        );
    }
}

impl GraphHook {
    pub fn name(self) -> &'static str {
        match self {
            GraphHook::CreateNodes => "createNodes",
            GraphHook::CreateDependencies => "createDependencies",
            GraphHook::CreateMetadata => "createMetadata",
        }
    }
}

/// A finished build, which any number of callers can read.
pub struct BuiltGraph {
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
    pub fn has_errors(&self) -> bool {
        !self.configuration_errors.is_empty() || !self.errors.is_empty()
    }

    pub fn state(&self) -> Option<&Arc<GraphState>> {
        self.state.as_ref()
    }

    pub fn files(&self) -> &Arc<Vec<FileData>> {
        &self.file_references.all_workspace_files
    }

    pub fn graph(&self) -> &Arc<ProjectGraph> {
        &self.graph
    }

    pub fn output(&self) -> &Arc<GraphOutput> {
        &self.output
    }

    pub fn file_references(&self) -> &WorkspaceFileReferences {
        &self.file_references
    }

    pub fn configuration_errors(&self) -> &Arc<Vec<ConfigurationErrorOutput>> {
        &self.configuration_errors
    }

    pub fn errors(&self) -> &Arc<Vec<ErrorOutput>> {
        &self.errors
    }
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
