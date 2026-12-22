use crate::native::types::JsInputs;
use std::collections::HashMap;

#[napi(object)]
pub struct ExternalNode {
    /// The ecosystem the node belongs to, `npm` for a package the JS lock-file
    /// parsers found. Optional because a plugin may leave it unset.
    pub r#type: Option<String>,
    pub package_name: Option<String>,
    pub version: String,
    pub hash: Option<String>,
}

#[napi(object)]
#[derive(Default)]
pub struct Target {
    pub executor: Option<String>,
    #[napi(
        ts_type = "Array<InputsInput | string | FileSetInput | RuntimeInput | EnvironmentInput | ExternalDependenciesInput | DepsOutputsInput | WorkingDirectoryInput | JsonInput>"
    )]
    pub inputs: Option<Vec<JsInputs>>,
    pub outputs: Option<Vec<String>>,
    pub options: Option<String>,
    pub configurations: Option<String>,
    pub parallelism: Option<bool>,
    /// The workspace project a local `@nx/*` executor loads from.
    pub executor_project: Option<String>,
    /// Test file of an atomized target, from the plugin's testFileDirectives.
    pub test_file: Option<String>,
}

#[napi(object)]
#[derive(Default)]
pub struct Project {
    pub root: String,
    #[napi(
        ts_type = "Record<string, Array<InputsInput | string | FileSetInput | RuntimeInput | EnvironmentInput | ExternalDependenciesInput | DepsOutputsInput | WorkingDirectoryInput | JsonInput>>"
    )]
    pub named_inputs: Option<HashMap<String, Vec<JsInputs>>>,
    pub tags: Option<Vec<String>>,
    pub targets: HashMap<String, Target>,
}

#[napi(object)]
pub struct ProjectGraph {
    pub nodes: HashMap<String, Project>,
    pub dependencies: HashMap<String, Vec<String>>,
    pub external_nodes: HashMap<String, ExternalNode>,
}
