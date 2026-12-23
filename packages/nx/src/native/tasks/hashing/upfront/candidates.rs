use std::collections::HashSet;

use tracing::trace;

use crate::native::tasks::hashing::hash_planner::HashPlanner;
use crate::native::tasks::hashing::ultracache_eligibility::ultracache_deferred_task_ids;
use crate::native::tasks::types::{Task, TaskGraph};
use crate::native::ultracache::UltracacheConfigurations;

/// The tasks the hasher is asked for: `tasks` without those that have a custom
/// hasher, that their Ultracache configuration defers, or whose own inputs
/// read a dependency's outputs. Planning defers more of them.
pub(super) fn candidates<'g>(
    tasks: &[&'g Task],
    task_graph: &TaskGraph,
    planner: &HashPlanner,
    custom_hasher_task_ids: &[String],
    configurations: Option<&UltracacheConfigurations>,
) -> Vec<&'g Task> {
    let custom_hasher: HashSet<&str> = custom_hasher_task_ids.iter().map(String::as_str).collect();
    let deferred: HashSet<String> = configurations
        .map(|configurations| ultracache_deferred_task_ids(configurations, task_graph))
        .unwrap_or_default()
        .into_iter()
        .collect();
    let candidates: Vec<&Task> = tasks
        .iter()
        .copied()
        .filter(|task| {
            !custom_hasher.contains(task.id.as_str())
                && !deferred.contains(&task.id)
                && !reads_dependency_outputs(task, task_graph, planner)
        })
        .collect();
    trace!(
        "{} of {} tasks are candidates to hash up front",
        candidates.len(),
        tasks.len()
    );
    candidates
}

fn reads_dependency_outputs(task: &Task, task_graph: &TaskGraph, planner: &HashPlanner) -> bool {
    task_graph
        .dependencies
        .get(&task.id)
        .is_some_and(|dependencies| !dependencies.is_empty())
        && planner.has_deps_outputs(task)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::native::config::project::{InputDefinition, InputEntry};
    use crate::native::project_graph::hashing::{HashingProjectGraph, Project, Target};
    use crate::native::test_utils::{strings, task_graph};
    use crate::native::types::NxJson;
    use napi::bindgen_prelude::External;
    use std::collections::HashMap;
    use std::sync::Arc;

    fn target(inputs: Vec<InputEntry>) -> Target {
        Target {
            inputs: Some(inputs.into()),
            ..Default::default()
        }
    }

    fn outputs_of_dependencies() -> InputEntry {
        InputEntry::Definition(InputDefinition::DependentTasksOutputFiles {
            dependent_tasks_output_files: "**/*.d.ts".into(),
            transitive: None,
        })
    }

    /// `app`'s `typecheck` and `lint` read their dependencies' outputs, and
    /// `broken` names an input nothing defines
    fn planner() -> HashPlanner {
        let app = Project {
            root: "apps/app".into(),
            targets: HashMap::from([
                ("build".into(), target(vec![])),
                ("custom".into(), target(vec![])),
                ("typecheck".into(), target(vec![outputs_of_dependencies()])),
                ("lint".into(), target(vec![outputs_of_dependencies()])),
                (
                    "broken".into(),
                    target(vec![InputEntry::Named("gone".into())]),
                ),
            ]),
            ..Default::default()
        };
        let graph = HashingProjectGraph {
            nodes: HashMap::from([("app".into(), app)]),
            dependencies: HashMap::new(),
            external_nodes: HashMap::new(),
        };
        let nx_json = NxJson {
            named_inputs: None,
            max_cache_size: None,
        };
        HashPlanner::new(nx_json, &External::new(Arc::new(graph)))
    }

    fn candidate_ids(custom_hasher: &[&str]) -> Vec<String> {
        let graph = task_graph(
            &[
                ("app:build", &[]),
                ("app:custom", &[]),
                ("app:typecheck", &[]),
                ("app:lint", &[]),
                ("app:broken", &[]),
            ],
            &[
                ("app:typecheck", &["app:build"]),
                ("app:broken", &["app:build"]),
            ],
        );
        let tasks: Vec<&Task> = graph.tasks.values().collect();
        candidates(&tasks, &graph, &planner(), &strings(custom_hasher), None)
            .iter()
            .map(|task| task.id.clone())
            .collect()
    }

    #[test]
    fn leaves_out_tasks_with_a_custom_hasher() {
        assert!(!candidate_ids(&["app:custom"]).contains(&"app:custom".to_string()));
        assert!(candidate_ids(&[]).contains(&"app:custom".to_string()));
    }

    #[test]
    fn leaves_out_a_task_that_reads_the_outputs_of_tasks_it_depends_on() {
        let candidates = candidate_ids(&[]);
        assert!(!candidates.contains(&"app:typecheck".to_string()));
        // The same input, with no dependency to read from
        assert!(candidates.contains(&"app:lint".to_string()));
    }

    #[test]
    fn keeps_a_task_whose_inputs_do_not_expand_for_planning_to_report() {
        assert!(candidate_ids(&[]).contains(&"app:broken".to_string()));
    }

    #[test]
    fn keeps_the_order_the_tasks_were_given_in() {
        assert_eq!(
            candidate_ids(&["app:custom"]),
            ["app:build", "app:lint", "app:broken"]
        );
    }
}
