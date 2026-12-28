use std::collections::HashMap;

use super::envs::CandidateEnvs;
use super::results::{UpfrontHash, UpfrontHashDetails};
use crate::native::hasher::hash_array;
use crate::native::tasks::hashing::hash_planner::HashPlanner;
use crate::native::tasks::hashing::task_hasher::TaskHasher;
use crate::native::tasks::types::{Task, TaskGraph};
use crate::native::ultracache::UltracacheConfigurations;

/// `InProcessTaskHasher.hashTasksUpfront` with JS's hasher and planner, sharing their caches
pub(super) struct InProcess<'a> {
    pub hasher: &'a TaskHasher,
    pub planner: &'a HashPlanner,
    /// The hasher's, which the planner plans from as `NativeTaskHasherImpl.plan` does
    pub configurations: Option<&'a UltracacheConfigurations>,
    /// `ultracacheEligibilityOptions`' `customHasherTaskIds`
    pub custom_hasher_task_ids: &'a [String],
    pub cwd: String,
    pub collect_inputs: bool,
    pub skip_hash_details: bool,
}

impl InProcess<'_> {
    /// Each candidate's `Hash`, unless the planner deferred it
    pub fn hash<'t>(
        self,
        candidates: &[&'t Task],
        task_graph: &TaskGraph,
        envs: &CandidateEnvs,
        overrides: &HashMap<String, String>,
    ) -> anyhow::Result<Vec<(&'t Task, UpfrontHash)>> {
        let ids = candidates.iter().map(|task| task.id.as_str()).collect();
        let plans = self.planner.get_plans_internal(
            ids,
            task_graph,
            self.configurations,
            self.custom_hasher_task_ids,
        )?;
        let partial = self.hasher.hash_upfront(
            &plans,
            |task_id| envs.of(task_id),
            self.cwd,
            Some(self.collect_inputs),
        )?;
        let hashed = candidates.iter().filter_map(|task| {
            let (_, hash) = partial.0.remove(&task.id)?;
            let command = hash_task_command(task, overrides.get(&task.id));
            let hash = UpfrontHash {
                value: hash_array(vec![Some(hash.value), Some(command.clone())]),
                details: (!self.skip_hash_details).then(|| UpfrontHashDetails {
                    command,
                    nodes: hash.details,
                }),
                inputs: self.collect_inputs.then_some(hash.inputs),
            };
            Some((*task, hash))
        });
        Ok(hashed.collect())
    }
}

/// `hashTaskCommand`. `overrides` is `JSON.stringify` of the task's sorted
/// overrides, which only JS writes as JS does.
fn hash_task_command(task: &Task, overrides: Option<&String>) -> String {
    hash_array(vec![
        Some(task.target.project.clone()),
        Some(task.target.target.clone()),
        Some(task.target.configuration.clone().unwrap_or_default()),
        Some(overrides.map_or_else(|| "{}".to_string(), String::clone)),
    ])
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::native::tasks::types::TaskTarget;

    #[test]
    fn a_task_without_overrides_hashes_its_command_as_an_empty_object() {
        let task = Task {
            target: TaskTarget {
                project: "app".into(),
                target: "build".into(),
                configuration: None,
            },
            ..Default::default()
        };
        let empty = "{}".to_string();
        assert_eq!(
            hash_task_command(&task, None),
            hash_task_command(&task, Some(&empty))
        );
        assert_eq!(
            hash_task_command(&task, None),
            hash_array(vec![
                Some("app".into()),
                Some("build".into()),
                Some(String::new()),
                Some("{}".into())
            ])
        );
    }
}
