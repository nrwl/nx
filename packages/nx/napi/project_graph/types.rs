use std::collections::HashMap;

use napi::bindgen_prelude::Either9;
use nx_core::project_graph::types as core;
use nx_core::tasks::{
    DepsOutputsInput, EnvironmentInput, ExternalDependenciesInput, FileSetInput, InputsInput,
    JsonInput, RuntimeInput, WorkingDirectoryInput,
};

pub type JsInputs = Either9<
    InputsInput,
    String,
    FileSetInput,
    RuntimeInput,
    EnvironmentInput,
    ExternalDependenciesInput,
    DepsOutputsInput,
    WorkingDirectoryInput,
    JsonInput,
>;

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
}

#[napi(object)]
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

impl From<ExternalNode> for core::ExternalNode {
    fn from(node: ExternalNode) -> Self {
        Self {
            r#type: node.r#type,
            package_name: node.package_name,
            version: node.version,
            hash: node.hash,
        }
    }
}

impl From<Target> for core::Target {
    fn from(target: Target) -> Self {
        Self {
            executor: target.executor,
            inputs: target.inputs,
            outputs: target.outputs,
            options: target.options,
            configurations: target.configurations,
            parallelism: target.parallelism,
            executor_project: target.executor_project,
        }
    }
}

impl From<Project> for core::Project {
    fn from(project: Project) -> Self {
        Self {
            root: project.root,
            named_inputs: project.named_inputs,
            tags: project.tags,
            targets: project
                .targets
                .into_iter()
                .map(|(name, target)| (name, target.into()))
                .collect(),
        }
    }
}

impl From<ProjectGraph> for core::ProjectGraph {
    fn from(graph: ProjectGraph) -> Self {
        Self {
            nodes: graph
                .nodes
                .into_iter()
                .map(|(name, project)| (name, project.into()))
                .collect(),
            dependencies: graph.dependencies,
            external_nodes: graph
                .external_nodes
                .into_iter()
                .map(|(name, node)| (name, node.into()))
                .collect(),
        }
    }
}
