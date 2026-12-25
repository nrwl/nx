use indexmap::IndexMap;
use serde::{Deserialize, Serialize};

use nx_ipc::relayed::Relayed;
use nx_ipc::value::DaemonValue;

use crate::tasks::types::TaskResult;
use nx_project_graph::ProjectGraphExternalNode;
use nx_project_graph::config::nx_json::NxJsonConfiguration;
use nx_project_graph::config::project::{
    OptionalRootProjectConfiguration, ProjectConfiguration, ProjectMetadata,
};
use nx_project_graph::file_map::FileMap;

/// `CreateNodesContext` in project-graph/plugins/public-api.ts.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateNodesContext {
    pub nx_json_configuration: Relayed<NxJsonConfiguration>,
    pub workspace_root: String,
}

/// `CreateNodesResult` in project-graph/plugins/public-api.ts.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateNodesResult {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub projects: Option<IndexMap<String, Relayed<OptionalRootProjectConfiguration>>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub external_nodes: Option<IndexMap<String, Relayed<ProjectGraphExternalNode>>>,
    /// Keys a plugin wrote that the TS type does not declare.
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

/// `CreateNodesResultArray` in project-graph/plugins/public-api.ts: each
/// config file with what it produced.
pub type CreateNodesResultArray = Vec<(String, CreateNodesResult)>;

/// `CreateDependenciesContext` in project-graph/plugins/public-api.ts.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateDependenciesContext {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub external_nodes: Option<IndexMap<String, Relayed<ProjectGraphExternalNode>>>,
    pub projects: IndexMap<String, Relayed<ProjectConfiguration>>,
    pub nx_json_configuration: Relayed<NxJsonConfiguration>,
    pub file_map: FileMap,
    pub files_to_process: FileMap,
    pub workspace_root: String,
}

/// `CreateMetadataContext` in project-graph/plugins/public-api.ts.
pub type CreateMetadataContext = CreateNodesContext;

/// An entry of `ProjectsMetadata`: `Pick<ProjectConfiguration, 'metadata'>`.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
pub struct ProjectMetadataEntry {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metadata: Option<ProjectMetadata>,
    /// Keys a plugin wrote that the TS type does not declare.
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

/// `ProjectsMetadata` in project-graph/plugins/public-api.ts.
pub type ProjectsMetadata = IndexMap<String, Relayed<ProjectMetadataEntry>>;

/// `PreTasksExecutionContext` in project-graph/plugins/public-api.ts.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreTasksExecutionContext {
    pub id: String,
    pub workspace_root: String,
    pub nx_json_configuration: Relayed<NxJsonConfiguration>,
    pub argv: Vec<String>,
}

/// `PostTasksExecutionContext` in project-graph/plugins/public-api.ts.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PostTasksExecutionContext {
    pub id: String,
    pub workspace_root: String,
    pub nx_json_configuration: Relayed<NxJsonConfiguration>,
    pub task_results: IndexMap<String, Relayed<TaskResult>>,
    pub argv: Vec<String>,
    pub start_time: f64,
    pub end_time: f64,
}

/// `RawProjectGraphDependency` in project-graph/project-graph-builder.ts,
/// told apart by its `type`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum RawProjectGraphDependency {
    Implicit {
        source: String,
        target: String,
    },
    Static {
        source: String,
        target: String,
        #[serde(
            rename = "sourceFile",
            default,
            skip_serializing_if = "Option::is_none"
        )]
        source_file: Option<String>,
    },
    Dynamic {
        source: String,
        target: String,
        #[serde(rename = "sourceFile")]
        source_file: String,
    },
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn round_trip<T: serde::de::DeserializeOwned + Serialize>(value: serde_json::Value) {
        let typed: T = serde_json::from_value(value.clone()).unwrap();
        assert_eq!(serde_json::to_value(typed).unwrap(), value);
    }

    #[test]
    fn round_trips_raw_dependencies_of_each_type() {
        round_trip::<Vec<RawProjectGraphDependency>>(json!([
            { "type": "implicit", "source": "a", "target": "b" },
            { "type": "static", "source": "a", "target": "b", "sourceFile": "a.ts" },
            { "type": "static", "source": "a", "target": "b" },
            { "type": "dynamic", "source": "a", "target": "b", "sourceFile": "a.ts" }
        ]));
        assert!(
            serde_json::from_value::<RawProjectGraphDependency>(
                json!({ "type": "dynamic", "source": "a", "target": "b" })
            )
            .is_err()
        );
    }

    #[test]
    fn round_trips_create_nodes_results_with_and_without_a_root() {
        round_trip::<CreateNodesResultArray>(json!([
            ["apps/app/project.json", {
                "projects": {
                    "apps/app": { "name": "app", "targets": { "build": { "command": "tsc" } } },
                    "libs/lib": { "root": "libs/lib" }
                },
                "externalNodes": {
                    "npm:x": { "type": "npm", "name": "npm:x", "data": { "version": "1.0.0", "packageName": "x" } }
                }
            }]
        ]));
    }

    #[test]
    fn round_trips_a_post_tasks_execution_context() {
        round_trip::<PostTasksExecutionContext>(json!({
            "id": "run-1",
            "workspaceRoot": "/w",
            "nxJsonConfiguration": { "namedInputs": { "default": ["{projectRoot}/**/*"] } },
            "taskResults": {
                "app:build": {
                    "task": {
                        "id": "app:build",
                        "target": { "project": "app", "target": "build" },
                        "overrides": {},
                        "outputs": ["dist/app"],
                        "cache": true
                    },
                    "status": "success",
                    "code": 0
                }
            },
            "argv": ["nx", "run", "app:build"],
            "startTime": 1.5,
            "endTime": 2.5
        }));
    }

    #[test]
    fn round_trips_projects_metadata() {
        round_trip::<ProjectsMetadata>(json!({
            "app": { "metadata": { "technologies": ["react"], "custom": { "a": 1 } } },
            "lib": {}
        }));
    }

    #[test]
    fn relays_a_create_nodes_result_as_message_pack_would() {
        use nx_ipc::message_pack::{deserialize, encode};
        use nx_ipc::relayed::Relayed;
        use nx_ipc::value::DaemonValue;

        let relayed: Relayed<CreateNodesResult> = serde_json::from_value(json!({
            "projects": { "a": { "root": "a", "targets": { "t": { "executor": "x" } } } },
            "externalNodes": { "npm:x": { "type": "npm", "name": "npm:x", "data": { "version": "1", "packageName": "x" } } }
        }))
        .unwrap();
        let typed: CreateNodesResult = deserialize(&encode(relayed.raw()).unwrap(), None).unwrap();
        assert_eq!(relayed.read().unwrap(), typed);
        let encoded: DaemonValue = deserialize(&encode(&typed).unwrap(), None).unwrap();
        assert_eq!(*Relayed::of(&typed).unwrap().raw(), encoded);
    }
}
