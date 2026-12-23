use serde::{Deserialize, Serialize};

use crate::native::config::project::ProjectConfiguration;
use crate::native::ipc::relayed::Relayed;

/// The `type` of a `ProjectGraphProjectNode`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ProjectNodeType {
    App,
    E2e,
    #[default]
    Lib,
}

/// `ProjectGraphProjectNode` in config/project-graph.ts.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
pub struct ProjectGraphProjectNode {
    #[serde(rename = "type")]
    pub kind: ProjectNodeType,
    pub name: String,
    pub data: Relayed<ProjectNodeData>,
}

/// The `data` of a `ProjectGraphProjectNode`: `ProjectConfiguration & {
/// description?: string }`. `description` sits in the rest bag.
pub type ProjectNodeData = ProjectConfiguration;

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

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
