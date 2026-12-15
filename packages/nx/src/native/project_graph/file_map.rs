use indexmap::IndexMap;
use serde::{Deserialize, Serialize};

use crate::native::ipc::relayed::Relayed;

/// `DependencyType` in config/project-graph.ts.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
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
    pub deps: Option<Vec<Relayed<FileDataDependency>>>,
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

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn round_trip<T: serde::de::DeserializeOwned + Serialize>(value: serde_json::Value) {
        let typed: T = serde_json::from_value(value.clone()).unwrap();
        assert_eq!(serde_json::to_value(typed).unwrap(), value);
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
}
