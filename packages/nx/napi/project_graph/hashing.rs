use std::collections::HashMap;

use nx_core::project_graph::hashing as core;

use crate::types::{JsInputEntries, core_named_inputs};

#[napi(object)]
pub struct ExternalNode {
    /// The ecosystem the node belongs to, `npm` for a package the JS lock-file
    /// parsers found. Optional because a plugin may leave it unset.
    pub r#type: Option<String>,
    pub package_name: Option<String>,
    pub version: String,
    pub hash: Option<String>,
}

#[napi(object, object_to_js = false)]
pub struct Target {
    pub executor: Option<String>,
    #[napi(
        ts_type = "Array<import('../config/workspace-json-project-json').InputDefinition | string>"
    )]
    pub inputs: Option<JsInputEntries>,
    pub outputs: Option<Vec<String>>,
    pub options: Option<String>,
    pub configurations: Option<String>,
    pub default_configuration: Option<String>,
    pub parallelism: Option<bool>,
    /// The workspace project a local `@nx/*` executor loads from.
    pub executor_project: Option<String>,
    /// As written, for the task orchestrator's readiness checks
    #[napi(
        ts_type = "{ url: string; timeout?: number; interval?: number } | { port: number | string; host?: string; timeout?: number; interval?: number } | { command: string; timeout?: number; interval?: number } | { logMatches: string | Array<string>; timeout?: number; interval?: number } | { signal: true; timeout?: number } | null"
    )]
    pub ready_when: Option<serde_json::Value>,
    /// `metadata.nonAtomizedTarget`, for the task orchestrator
    pub non_atomized_target: Option<String>,
}

#[napi(object, object_to_js = false)]
pub struct Project {
    pub root: String,
    #[napi(
        ts_type = "Record<string, Array<import('../config/workspace-json-project-json').InputDefinition | string>>"
    )]
    pub named_inputs: Option<HashMap<String, JsInputEntries>>,
    pub tags: Option<Vec<String>>,
    pub targets: HashMap<String, Target>,
    /// `metadata.targetGroups`' values, for the task orchestrator
    pub target_groups: Option<Vec<Vec<String>>>,
}

#[napi(object, object_to_js = false)]
pub struct HashingProjectGraph {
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
            inputs: target.inputs.map(|JsInputEntries(inputs)| inputs),
            outputs: target.outputs,
            options: target.options,
            configurations: target.configurations,
            default_configuration: target.default_configuration,
            parallelism: target.parallelism,
            executor_project: target.executor_project,
            ready_when: target.ready_when,
            non_atomized_target: target.non_atomized_target,
        }
    }
}

impl From<Project> for core::Project {
    fn from(project: Project) -> Self {
        Self {
            root: project.root,
            named_inputs: project.named_inputs.map(core_named_inputs),
            tags: project.tags,
            targets: project
                .targets
                .into_iter()
                .map(|(name, target)| (name, target.into()))
                .collect(),
            target_groups: project.target_groups,
        }
    }
}

impl From<HashingProjectGraph> for core::HashingProjectGraph {
    fn from(graph: HashingProjectGraph) -> Self {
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
