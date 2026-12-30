use serde::{Deserialize, Serialize};

/// `ProjectGraphDependency` in config/project-graph.ts. Its type is open.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
pub struct ProjectGraphDependency {
    #[serde(rename = "type")]
    pub kind: String,
    pub target: String,
    pub source: String,
}
