use indexmap::IndexMap;
use serde::{Deserialize, Serialize};

use crate::native::ipc::value::DaemonValue;

use super::project::ProjectConfiguration;

/// `DependencyType` in config/project-graph.ts.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DependencyType {
    #[default]
    Static,
    Dynamic,
    Implicit,
}

/// `FileDataDependency` in config/project-graph.ts.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum FileDataDependency {
    /// A static dependency on its target.
    Target(String),
    TargetAndType(String, DependencyType),
    SourceTargetAndType(String, String, DependencyType),
}

/// `FileData` in config/project-graph.ts.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
pub struct FileData {
    pub file: String,
    pub hash: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deps: Option<Vec<FileDataDependency>>,
}

/// `ProjectFileMap` in config/project-graph.ts.
pub type ProjectFileMap = IndexMap<String, Vec<FileData>>;

/// `FileMap` in config/project-graph.ts.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileMap {
    pub non_project_files: Vec<FileData>,
    pub project_file_map: ProjectFileMap,
}

/// `ProjectGraph` in config/project-graph.ts.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectGraph {
    pub nodes: IndexMap<String, ProjectGraphProjectNode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub external_nodes: Option<IndexMap<String, ProjectGraphExternalNode>>,
    pub dependencies: IndexMap<String, Vec<ProjectGraphDependency>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
}

/// The `type` of a `ProjectGraphProjectNode`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ProjectType {
    App,
    E2e,
    #[default]
    Lib,
}

/// `ProjectGraphProjectNode` in config/project-graph.ts.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
pub struct ProjectGraphProjectNode {
    #[serde(rename = "type")]
    pub kind: ProjectType,
    pub name: String,
    pub data: ProjectNodeData,
}

/// The `data` of a `ProjectGraphProjectNode`: `ProjectConfiguration & { description?: string }`.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
pub struct ProjectNodeData {
    #[serde(flatten)]
    pub configuration: ProjectConfiguration,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

/// `ProjectGraphExternalNode` in config/project-graph.ts.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
pub struct ProjectGraphExternalNode {
    #[serde(rename = "type")]
    pub kind: String,
    pub name: String,
    pub data: ExternalNodeData,
    /// Keys a plugin wrote that the TS type does not declare.
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

/// The `data` of a `ProjectGraphExternalNode`.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalNodeData {
    pub version: String,
    pub package_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hash: Option<String>,
    /// Keys a plugin wrote that the TS type does not declare.
    #[serde(flatten)]
    pub rest: IndexMap<String, DaemonValue>,
}

/// `ProjectGraphDependency` in config/project-graph.ts. Its type is open.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
pub struct ProjectGraphDependency {
    #[serde(rename = "type")]
    pub kind: String,
    pub target: String,
    pub source: String,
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
    fn round_trips_a_project_graph() {
        round_trip::<ProjectGraph>(json!({
            "nodes": {
                "app": {
                    "type": "app",
                    "name": "app",
                    "data": {
                        "root": "apps/app",
                        "description": "the app",
                        "targets": { "build": { "executor": "nx:noop", "options": { "x": 1 } } },
                        "metadata": { "owner": "team-a", "technologies": ["react"] }
                    }
                }
            },
            "externalNodes": {
                "npm:react": {
                    "type": "npm",
                    "name": "npm:react",
                    "data": { "version": "19.0.0", "packageName": "react", "hash": "abc", "registry": "npmjs" },
                    "custom": true
                }
            },
            "dependencies": {
                "app": [{ "type": "static", "source": "app", "target": "npm:react" }],
                "npm:react": [{ "type": "custom", "source": "npm:react", "target": "app" }]
            },
            "version": "6.0"
        }));
    }

    #[test]
    fn round_trips_every_file_dependency_form() {
        round_trip::<FileMap>(json!({
            "nonProjectFiles": [{ "file": "nx.json", "hash": "1" }],
            "projectFileMap": {
                "app": [{
                    "file": "apps/app/main.ts",
                    "hash": "2",
                    "deps": ["lib", ["npm:react", "static"], ["app", "lib", "dynamic"]]
                }]
            }
        }));
    }

    #[test]
    fn refuses_a_project_node_of_another_type() {
        assert!(
            serde_json::from_value::<ProjectGraphProjectNode>(json!({
                "type": "npm",
                "name": "x",
                "data": { "root": "x" }
            }))
            .is_err()
        );
    }
}
