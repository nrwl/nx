use crate::tasks::types::Task;
use nx_project_graph::config::project::InputEntry;
use std::collections::HashMap;

pub struct ExternalNode {
    /// The ecosystem the node belongs to, `npm` for a package the JS lock-file
    /// parsers found. Optional because a plugin may leave it unset.
    pub r#type: Option<String>,
    pub package_name: Option<String>,
    pub version: String,
    pub hash: Option<String>,
}

#[derive(Default)]
pub struct Target {
    pub executor: Option<String>,
    pub inputs: Option<Vec<InputEntry>>,
    pub outputs: Option<Vec<String>>,
    pub options: Option<String>,
    pub configurations: Option<String>,
    pub default_configuration: Option<String>,
    pub parallelism: Option<bool>,
    /// The workspace project a local `@nx/*` executor loads from.
    pub executor_project: Option<String>,
    /// As written, for the task orchestrator's readiness checks
    pub ready_when: Option<serde_json::Value>,
    /// `metadata.nonAtomizedTarget`, for the task orchestrator
    pub non_atomized_target: Option<String>,
}

#[derive(Default)]
pub struct Project {
    pub root: String,
    pub named_inputs: Option<HashMap<String, Vec<InputEntry>>>,
    pub tags: Option<Vec<String>>,
    pub targets: HashMap<String, Target>,
    /// `metadata.targetGroups`' values, for the task orchestrator
    pub target_groups: Option<Vec<Vec<String>>>,
}

#[derive(Default)]
pub struct HashingProjectGraph {
    pub nodes: HashMap<String, Project>,
    pub dependencies: HashMap<String, Vec<String>>,
    pub external_nodes: HashMap<String, ExternalNode>,
}

impl HashingProjectGraph {
    /// `getTargetConfigurationForTask`
    pub fn target_of(&self, task: &Task) -> Result<Option<&Target>, String> {
        let project = &task.target.project;
        let Some(node) = self.nodes.get(project) else {
            return Err(format!(
                "Task \"{}\" references project \"{project}\", which does not exist in the project graph. This can happen when the project graph in this environment diverges from the one the task was created from.",
                task.id
            ));
        };
        Ok(node.targets.get(&task.target.target))
    }

    /// `getOwnerTargetForTask`, where it finds an atomized target's group
    pub fn env_owner_target(&self, task: &Task) -> Option<(String, String)> {
        let project = self.nodes.get(&task.target.project)?;
        project
            .target_groups
            .iter()
            .flatten()
            .filter(|targets| targets.contains(&task.target.target))
            .flatten()
            .find_map(|target| {
                let non_atomized = project.targets.get(target)?.non_atomized_target.as_ref();
                non_atomized
                    .filter(|t| !t.is_empty())
                    .map(|t| (target.clone(), t.clone()))
            })
    }

    /// `getExecutorNameForTask`
    pub fn executor_name(&self, task: &Task) -> Result<Option<&str>, String> {
        Ok(self.target_of(task)?.and_then(|t| t.executor.as_deref()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_task_whose_project_is_missing_has_no_executor() {
        let graph = HashingProjectGraph::default();
        let error = graph
            .executor_name(&Task::new("gone", "build"))
            .unwrap_err();
        assert!(
            error.starts_with(
                r#"Task "gone:build" references project "gone", which does not exist"#
            ),
            "{error}"
        );
    }
}
