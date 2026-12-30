//! The plugin worker protocol as the client speaks it: every request it sends
//! `isolation/plugin-worker.ts`, and what it reads back. A message is
//! `{ type, payload, tx, workspaceRoot }`; a result's type is the request's
//! with `Result` appended.

use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::Arc;

use super::cache::EnvReads;
use crate::native::config::nx_json::PluginConfiguration;
use crate::native::ipc::relayed::Relayed;
use crate::native::ipc::value::DaemonValue;
use crate::native::plugins::public_api::{
    CreateDependenciesContext, CreateMetadataContext, CreateNodesContext, CreateNodesResult,
    PostTasksExecutionContext, PreTasksExecutionContext, ProjectsMetadata,
    RawProjectGraphDependency,
};
use crate::native::project_graph::ProjectGraph;

#[derive(Debug, Clone, Serialize)]
#[napi(
    discriminant = "type",
    discriminant_case = "camelCase",
    object_to_js = false,
    object_from_js = false
)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum PluginWorkerRequest {
    Load { payload: PluginWorkerLoadPayload },
    CreateNodes { payload: CreateNodesPayload },
    CreateDependencies { payload: CreateDependenciesPayload },
    CreateMetadata { payload: CreateMetadataPayload },
    PreTasksExecution { payload: PreTasksExecutionPayload },
    PostTasksExecution { payload: PostTasksExecutionPayload },
    SetWorkerEnv { payload: HashMap<String, String> },
}

impl PluginWorkerRequest {
    pub fn kind(&self) -> &'static str {
        match self {
            Self::Load { .. } => "load",
            Self::CreateNodes { .. } => "createNodes",
            Self::CreateDependencies { .. } => "createDependencies",
            Self::CreateMetadata { .. } => "createMetadata",
            Self::PreTasksExecution { .. } => "preTasksExecution",
            Self::PostTasksExecution { .. } => "postTasksExecution",
            Self::SetWorkerEnv { .. } => "setWorkerEnv",
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[napi(object, object_to_js = false, object_from_js = false)]
#[serde(rename_all = "camelCase")]
pub struct PluginWorkerLoadPayload {
    #[napi(ts_type = "import('../config/nx-json').PluginConfiguration")]
    pub plugin: Relayed<PluginConfiguration>,
    pub root: String,
    pub name: String,
    pub plugin_path: String,
    #[napi(js_name = "shouldRegisterTSTranspiler")]
    #[serde(rename = "shouldRegisterTSTranspiler")]
    pub should_register_ts_transpiler: bool,
}

#[derive(Debug, Clone, Serialize)]
#[napi(object, object_to_js = false, object_from_js = false)]
#[serde(rename_all = "camelCase")]
pub struct CreateNodesPayload {
    #[napi(ts_type = "Array<string>")]
    #[serde(serialize_with = "shared")]
    pub config_files: Arc<Vec<String>>,
    #[napi(ts_type = "import('../project-graph/plugins/public-api').CreateNodesContext")]
    #[serde(serialize_with = "shared")]
    pub context: Arc<CreateNodesContext>,
    #[napi(skip)]
    #[serde(flatten)]
    pub trace: TracePayload,
}

/// How a graph hook call is recorded for the plugin cache.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TracePayload {
    /// Names the call in the worker's read log. Without it, the call is not traced.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trace_id: Option<String>,
    /// Run with the plugin's own result caches off, so it reads every input.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub bypass_plugin_caches: bool,
}

#[derive(Debug, Clone, Serialize)]
#[napi(object, object_to_js = false, object_from_js = false)]
pub struct CreateDependenciesPayload {
    #[napi(ts_type = "import('../project-graph/plugins/public-api').CreateDependenciesContext")]
    #[serde(serialize_with = "shared")]
    pub context: Arc<CreateDependenciesContext>,
    #[napi(skip)]
    #[serde(flatten)]
    pub trace: TracePayload,
}

#[derive(Debug, Clone, Serialize)]
#[napi(object, object_to_js = false, object_from_js = false)]
pub struct CreateMetadataPayload {
    #[napi(ts_type = "import('../config/project-graph').ProjectGraph")]
    #[serde(serialize_with = "shared")]
    pub graph: Arc<Relayed<ProjectGraph>>,
    #[napi(ts_type = "import('../project-graph/plugins/public-api').CreateMetadataContext")]
    #[serde(serialize_with = "shared")]
    pub context: Arc<CreateMetadataContext>,
    #[napi(skip)]
    #[serde(flatten)]
    pub trace: TracePayload,
}

#[derive(Debug, Clone, Serialize)]
#[napi(object, object_to_js = false, object_from_js = false)]
pub struct PreTasksExecutionPayload {
    #[napi(ts_type = "import('../project-graph/plugins/public-api').PreTasksExecutionContext")]
    pub context: PreTasksExecutionContext,
}

#[derive(Debug, Clone, Serialize)]
#[napi(object, object_to_js = false, object_from_js = false)]
pub struct PostTasksExecutionPayload {
    #[napi(
        ts_type = "import('../project-graph/plugins/task-results-stub').MaybeStubbedPostTasksExecutionContext"
    )]
    pub context: MaybeStubbedPostTasksExecutionContext,
}

/// Every plugin's request shares one context or graph, so none is cloned.
fn shared<T: Serialize, S: serde::Serializer>(
    value: &Arc<T>,
    serializer: S,
) -> Result<S::Ok, S::Error> {
    T::serialize(value, serializer)
}

/// `MaybeStubbedPostTasksExecutionContext`: a stubbed context carries each
/// task's terminal output as a path the worker reads back.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MaybeStubbedPostTasksExecutionContext {
    #[serde(flatten)]
    pub context: PostTasksExecutionContext,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stubbed_terminal_outputs: Option<IndexMap<String, String>>,
}

/// What a worker's `createNodes` answers: each config file with the plugin
/// that read it and what it produced.
pub type CreateNodesResults = Vec<(String, Relayed<String>, Relayed<CreateNodesResult>)>;

/// What `preTasksExecution` set on `process.env`, which takes any value.
pub type EnvMutations = IndexMap<String, DaemonValue>;

/// A hook's result payload. Only the field its hook answers with is set. What
/// the worker builds is typed; what the plugin returned is relayed.
#[derive(Debug, Default, Deserialize)]
pub struct HookOutcome {
    /// Absent reads as success, as the TS client's `success === false` does.
    #[serde(default)]
    pub success: Option<bool>,
    #[serde(default)]
    pub error: Option<DaemonValue>,
    #[serde(default)]
    pub result: Option<CreateNodesResults>,
    #[serde(default)]
    pub dependencies: Option<Relayed<Vec<RawProjectGraphDependency>>>,
    #[serde(default)]
    pub metadata: Option<Relayed<ProjectsMetadata>>,
    #[serde(default)]
    pub mutations: Option<EnvMutations>,
    /// What a traced call read, or nothing when its trace may be incomplete.
    #[serde(default, rename = "envReads")]
    pub env_reads: Option<EnvReads>,
    /// The context fields a traced `createDependencies` read.
    #[serde(default, rename = "contextReads")]
    pub context_reads: Option<Vec<String>>,
}

/// A hook result frame, read as far as its payload.
#[derive(Deserialize)]
pub struct HookFrame {
    #[serde(default)]
    pub payload: HookOutcome,
}

/// A request with the fields every message carries.
#[derive(Serialize)]
pub struct Envelope<'a> {
    #[serde(flatten)]
    pub request: &'a PluginWorkerRequest,
    pub tx: &'a str,
    #[serde(rename = "workspaceRoot")]
    pub workspace_root: &'a str,
}

/// What a plugin offers, from a successful `loadResult`. What the plugin and
/// `nx.json` wrote is relayed.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[napi(object, object_to_js = false, object_from_js = false)]
#[serde(rename_all = "camelCase")]
pub struct PluginWorkerLoadResult {
    #[napi(ts_type = "string")]
    pub name: Relayed<String>,
    #[napi(ts_type = "Array<string>")]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub include: Option<Relayed<Vec<String>>>,
    #[napi(ts_type = "Array<string>")]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exclude: Option<Relayed<Vec<String>>>,
    #[napi(ts_type = "string")]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub create_nodes_pattern: Option<Relayed<String>>,
    #[serde(default)]
    pub has_create_dependencies: bool,
    #[serde(default)]
    pub has_process_project_graph: bool,
    #[serde(default)]
    pub has_create_metadata: bool,
    #[serde(default)]
    pub has_pre_tasks_execution: bool,
    #[serde(default)]
    pub has_post_tasks_execution: bool,
    /// Whether the plugin's manifest says the hook reads nothing that its earlier
    /// hooks left in the worker.
    #[serde(default)]
    pub standalone_dependencies: bool,
    #[serde(default)]
    pub standalone_metadata: bool,
    /// What a traced worker read of the environment as it loaded the plugin.
    #[napi(skip)]
    #[serde(default, skip_serializing)]
    pub env_reads: Option<EnvReads>,
}

/// Any result frame, read only as far as its payload.
#[derive(Deserialize)]
pub struct ResultFrame {
    #[serde(default)]
    pub payload: DaemonValue,
}

pub const EMIT_LOG: &str = "emitLog";

pub fn is_result_type(kind: &str) -> bool {
    matches!(
        kind,
        "loadResult"
            | "createNodesResult"
            | "createDependenciesResult"
            | "createMetadataResult"
            | "preTasksExecutionResult"
            | "postTasksExecutionResult"
            | "setWorkerEnvResult"
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn writes_requests_as_the_worker_reads_them() {
        let request = PluginWorkerRequest::CreateNodes {
            payload: CreateNodesPayload {
                config_files: Arc::new(vec!["a/project.json".into()]),
                context: Arc::new(CreateNodesContext {
                    workspace_root: "/repo".into(),
                    ..Default::default()
                }),
                trace: TracePayload::default(),
            },
        };
        let envelope = Envelope {
            request: &request,
            tx: "p:1:createNodes:0",
            workspace_root: "/repo",
        };
        assert_eq!(
            serde_json::to_value(&envelope).unwrap(),
            json!({
                "type": "createNodes",
                "payload": {
                    "configFiles": ["a/project.json"],
                    "context": { "nxJsonConfiguration": {}, "workspaceRoot": "/repo" },
                },
                "tx": "p:1:createNodes:0",
                "workspaceRoot": "/repo",
            })
        );
    }

    #[test]
    fn names_the_load_flag_as_the_worker_does() {
        let request = PluginWorkerRequest::Load {
            payload: PluginWorkerLoadPayload {
                plugin: DaemonValue::String("p".into()).into(),
                root: "/repo".into(),
                name: "p".into(),
                plugin_path: "/p/index.js".into(),
                should_register_ts_transpiler: true,
            },
        };
        let value = serde_json::to_value(&request).unwrap();
        assert_eq!(value["payload"]["shouldRegisterTSTranspiler"], json!(true));
        assert_eq!(value["payload"]["pluginPath"], json!("/p/index.js"));
    }

    #[test]
    fn keeps_a_stubbed_contexts_terminal_output_paths() {
        let context = json!({
            "id": "run",
            "workspaceRoot": "/repo",
            "nxJsonConfiguration": {},
            "taskResults": {},
            "argv": [],
            "startTime": 1.0,
            "endTime": 2.0,
            "stubbedTerminalOutputs": { "app:build": "/cache/terminalOutputs/abc" },
        });
        let typed: MaybeStubbedPostTasksExecutionContext =
            serde_json::from_value(context.clone()).unwrap();
        assert_eq!(serde_json::to_value(typed).unwrap(), context);
    }

    #[test]
    fn reads_a_load_result_with_absent_fields() {
        let result: PluginWorkerLoadResult = serde_json::from_value(json!({
            "name": "p",
            "createNodesPattern": "**/project.json",
            "hasCreateDependencies": true,
            "success": true,
        }))
        .unwrap();
        assert_eq!(
            result.create_nodes_pattern.unwrap().read().unwrap(),
            "**/project.json"
        );
        assert!(result.has_create_dependencies);
        assert!(result.include.is_none());
    }
}
