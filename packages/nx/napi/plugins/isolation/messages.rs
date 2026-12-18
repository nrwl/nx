use nx_core::config::nx_json::PluginConfiguration;
use nx_core::plugins::isolation::messages::{self as core, MaybeStubbedPostTasksExecutionContext};
use nx_core::plugins::public_api::{
    CreateDependenciesContext, CreateMetadataContext, CreateNodesContext, PreTasksExecutionContext,
};
use nx_core::project_graph::ProjectGraph;
use std::collections::HashMap;
use std::sync::Arc;

#[napi(
    discriminant = "type",
    discriminant_case = "camelCase",
    object_to_js = false,
    object_from_js = false
)]
pub enum PluginWorkerRequest {
    Load { payload: PluginWorkerLoadPayload },
    CreateNodes { payload: CreateNodesPayload },
    CreateDependencies { payload: CreateDependenciesPayload },
    CreateMetadata { payload: CreateMetadataPayload },
    PreTasksExecution { payload: PreTasksExecutionPayload },
    PostTasksExecution { payload: PostTasksExecutionPayload },
    SetWorkerEnv { payload: HashMap<String, String> },
}

#[napi(object, object_to_js = false, object_from_js = false)]
pub struct PluginWorkerLoadPayload {
    #[napi(ts_type = "import('../config/nx-json').PluginConfiguration")]
    pub plugin: PluginConfiguration,
    pub root: String,
    pub name: String,
    pub plugin_path: String,
    pub should_register_ts_transpiler: bool,
}

#[napi(object, object_to_js = false, object_from_js = false)]
pub struct CreateNodesPayload {
    pub config_files: Vec<String>,
    #[napi(ts_type = "import('../project-graph/plugins/public-api').CreateNodesContext")]
    pub context: CreateNodesContext,
}

#[napi(object, object_to_js = false, object_from_js = false)]
pub struct CreateDependenciesPayload {
    #[napi(ts_type = "import('../project-graph/plugins/public-api').CreateDependenciesContext")]
    pub context: Arc<CreateDependenciesContext>,
}

#[napi(object, object_to_js = false, object_from_js = false)]
pub struct CreateMetadataPayload {
    #[napi(ts_type = "import('../config/project-graph').ProjectGraph")]
    pub graph: Arc<ProjectGraph>,
    #[napi(ts_type = "import('../project-graph/plugins/public-api').CreateMetadataContext")]
    pub context: CreateMetadataContext,
}

#[napi(object, object_to_js = false, object_from_js = false)]
pub struct PreTasksExecutionPayload {
    #[napi(ts_type = "import('../project-graph/plugins/public-api').PreTasksExecutionContext")]
    pub context: PreTasksExecutionContext,
}

#[napi(object, object_to_js = false, object_from_js = false)]
pub struct PostTasksExecutionPayload {
    #[napi(
        ts_type = "import('../project-graph/plugins/task-results-stub').MaybeStubbedPostTasksExecutionContext"
    )]
    pub context: MaybeStubbedPostTasksExecutionContext,
}

/// What a plugin offers, from a successful `loadResult`.
#[napi(object, object_from_js = false)]
pub struct PluginWorkerLoadResult {
    pub name: String,
    pub include: Option<Vec<String>>,
    pub exclude: Option<Vec<String>>,
    pub create_nodes_pattern: Option<String>,
    pub has_create_dependencies: bool,
    pub has_process_project_graph: bool,
    pub has_create_metadata: bool,
    pub has_pre_tasks_execution: bool,
    pub has_post_tasks_execution: bool,
}

impl From<core::PluginWorkerLoadResult> for PluginWorkerLoadResult {
    fn from(result: core::PluginWorkerLoadResult) -> Self {
        Self {
            name: result.name,
            include: result.include,
            exclude: result.exclude,
            create_nodes_pattern: result.create_nodes_pattern,
            has_create_dependencies: result.has_create_dependencies,
            has_process_project_graph: result.has_process_project_graph,
            has_create_metadata: result.has_create_metadata,
            has_pre_tasks_execution: result.has_pre_tasks_execution,
            has_post_tasks_execution: result.has_post_tasks_execution,
        }
    }
}
