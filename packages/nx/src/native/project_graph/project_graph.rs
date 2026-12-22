use indexmap::IndexMap;
use serde::{Deserialize, Serialize};

use crate::native::ipc::relayed::Relayed;

use super::dependency::ProjectGraphDependency;
use super::external_node::ProjectGraphExternalNode;
use super::project_node::ProjectGraphProjectNode;

/// `ProjectGraph` in config/project-graph.ts.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectGraph {
    pub nodes: IndexMap<String, ProjectGraphProjectNode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub external_nodes: Option<IndexMap<String, Relayed<ProjectGraphExternalNode>>>,
    pub dependencies: IndexMap<String, Vec<ProjectGraphDependency>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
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
}
