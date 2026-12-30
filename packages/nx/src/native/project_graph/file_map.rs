use indexmap::IndexMap;
use serde::{Deserialize, Deserializer, Serialize, Serializer};

/// `DependencyType` in config/project-graph.ts. A plugin may record any type
/// on a file's dependency, or none, so `Other` keeps what it wrote.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Default)]
pub enum DependencyType {
    #[default]
    Static,
    Dynamic,
    Implicit,
    Other(Option<String>),
}

impl DependencyType {
    pub fn name(&self) -> Option<&str> {
        match self {
            DependencyType::Static => Some("static"),
            DependencyType::Dynamic => Some("dynamic"),
            DependencyType::Implicit => Some("implicit"),
            DependencyType::Other(name) => name.as_deref(),
        }
    }
}

impl Serialize for DependencyType {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        self.name().serialize(serializer)
    }
}

impl<'de> Deserialize<'de> for DependencyType {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        Ok(
            match Option::<String>::deserialize(deserializer)?.as_deref() {
                Some("static") => DependencyType::Static,
                Some("dynamic") => DependencyType::Dynamic,
                Some("implicit") => DependencyType::Implicit,
                other => DependencyType::Other(other.map(String::from)),
            },
        )
    }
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

    #[test]
    fn keeps_a_dependency_type_it_does_not_know() {
        round_trip::<FileData>(json!({
            "file": "a.ts",
            "hash": "1",
            "deps": [["lib", "custom"], ["app", "lib", "custom"], ["lib", null], ["app", "lib", null]]
        }));
        let data: FileData =
            serde_json::from_value(json!({ "file": "a.ts", "hash": "1", "deps": [["lib", null]] }))
                .unwrap();
        assert_eq!(
            data.deps.unwrap()[0],
            FileDataDependency::TargetAndType("lib".into(), DependencyType::Other(None))
        );
    }
}
