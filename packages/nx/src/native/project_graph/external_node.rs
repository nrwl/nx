use indexmap::IndexMap;
use serde::{Deserialize, Serialize};

use crate::native::ipc::value::DaemonValue;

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
