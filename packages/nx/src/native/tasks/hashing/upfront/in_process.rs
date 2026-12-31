use super::UpfrontHashingOptions;
use super::envs::EnvsOfTasksToPlan;
use super::handoff::{Upfront, UpfrontHashing};
use super::results::{UpfrontHash, UpfrontHashDetails, UpfrontHashes, details_row};
use crate::native::hasher::hash_array;
use crate::native::tasks::details::TaskDetails;
use crate::native::tasks::hashing::task_hasher::TaskHasher;
use crate::native::tasks::task_io::has_task_input_subscribers;
use crate::native::tasks::types::{Task, TaskGraph};
use crate::native::ultracache::UltracacheConfigurations;

/// `InProcessTaskHasher.hashTasksUpfront` with the hasher and planner it hashes with, sharing their caches
pub(super) struct InProcess<'a> {
    pub hasher: &'a TaskHasher,
    /// The hasher's, which the planner plans from as `BuiltNativeTaskHasherImpl.plan` does
    pub configurations: Option<&'a UltracacheConfigurations>,
    pub options: UpfrontHashingOptions,
    pub details: Option<&'a TaskDetails>,
}

impl InProcess<'_> {
    /// Plans the tasks, hashes each one the planner does not defer, and records its details
    pub fn hash(
        self,
        tasks_to_plan: &[&Task],
        task_graph: &TaskGraph,
        envs: &EnvsOfTasksToPlan,
    ) -> anyhow::Result<Upfront<UpfrontHashes>> {
        let options = self.options;
        let collect_inputs = has_task_input_subscribers();
        let ids = tasks_to_plan.iter().map(|task| task.id.as_str()).collect();
        let plans = self.hasher.planner().get_plans_internal(
            ids,
            task_graph,
            self.configurations,
            options
                .plan_custom_hasher_task_ids
                .as_deref()
                .unwrap_or(&[]),
        )?;
        let partial = self.hasher.hash_upfront(
            &plans,
            |task_id| envs.of(task_id),
            options.cwd,
            Some(collect_inputs),
        )?;
        let hashed = tasks_to_plan.iter().filter_map(|task| {
            let (_, hash) = partial.0.remove(&task.id)?;
            let command = hash_task_command(task, options.overrides.get(&task.id));
            let hash = UpfrontHash {
                value: hash_array(vec![Some(hash.value), Some(command.clone())]),
                details: (!options.skip_hash_details).then_some(UpfrontHashDetails {
                    command,
                    nodes: hash.details,
                }),
                inputs: collect_inputs.then_some(hash.inputs),
            };
            Some((*task, hash))
        });
        let hashes: Vec<(&Task, UpfrontHash)> = hashed.collect();
        if let Some(details) = self.details {
            let rows = hashes.iter().map(|(task, hash)| details_row(task, hash));
            details.record_task_details(rows.collect())?;
        }
        let value = |(task, hash): &(&Task, _)| (task.id.clone(), UpfrontHash::value(hash));
        let handle = UpfrontHashing {
            envs: envs.by_task(),
            hashes: hashes.iter().map(value).collect(),
            skip_hash_details: options.skip_hash_details,
        };
        let hashes = hashes
            .into_iter()
            .map(|(task, hash)| (task.id.clone(), hash));
        Ok(Upfront {
            hashes: UpfrontHashes(hashes.collect()),
            handle,
        })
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
