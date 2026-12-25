//! Which tasks a command can select: the ones it asked for, with each `nx:noop`
//! replaced by what it depends on.

use std::collections::{HashMap, HashSet};

use crate::native::project_graph::types::ProjectGraph;
use crate::native::tasks::types::TaskGraph;

pub(crate) struct Candidates<'a> {
    requested: HashSet<&'a str>,
    selectable: HashSet<&'a str>,
    /// Dependency -> the replaced noops that depend on it.
    replaced: HashMap<&'a str, Vec<&'a str>>,
}

impl<'a> Candidates<'a> {
    pub(crate) fn as_requested(requested: HashSet<&'a str>) -> Self {
        Self {
            selectable: requested.clone(),
            requested,
            replaced: HashMap::new(),
        }
    }

    /// Follows noops that depend on other noops down to the tasks that do work.
    /// A noop with no dependencies has nothing to stand in for it, so it stays.
    pub(crate) fn through_noops(
        graph: &ProjectGraph,
        task_graph: &'a TaskGraph,
        requested: HashSet<&'a str>,
    ) -> Self {
        let mut selectable = HashSet::new();
        let mut replaced: HashMap<&str, Vec<&str>> = HashMap::new();
        let mut seen = requested.clone();
        let mut stack: Vec<&str> = requested.iter().copied().collect();
        while let Some(id) = stack.pop() {
            let dependencies = if is_noop(graph, task_graph, id) {
                dependencies_of(task_graph, id)
            } else {
                vec![]
            };
            if dependencies.is_empty() {
                selectable.insert(id);
                continue;
            }
            for dependency in dependencies {
                replaced.entry(dependency).or_default().push(id);
                if seen.insert(dependency) {
                    stack.push(dependency);
                }
            }
        }
        Self {
            requested,
            selectable,
            replaced,
        }
    }

    pub(crate) fn contains(&self, id: &str) -> bool {
        self.selectable.contains(id)
    }

    pub(crate) fn len(&self) -> usize {
        self.selectable.len()
    }

    /// Every noop, requested or not, that gave way on the path to `selected`, sorted.
    pub(crate) fn noops_replaced_by(&self, selected: &[String]) -> Vec<String> {
        let mut seen: HashSet<&str> = HashSet::new();
        let mut stack: Vec<&str> = selected.iter().map(String::as_str).collect();
        while let Some(id) = stack.pop() {
            for noop in self.replaced.get(id).into_iter().flatten() {
                if seen.insert(noop) {
                    stack.push(noop);
                }
            }
        }
        let mut noops: Vec<String> = seen.into_iter().map(String::from).collect();
        noops.sort_unstable();
        noops
    }

    pub(crate) fn is_requested(&self, id: &str) -> bool {
        self.requested.contains(id)
    }
}

fn is_noop(graph: &ProjectGraph, task_graph: &TaskGraph, id: &str) -> bool {
    task_graph
        .tasks
        .get(id)
        .and_then(|task| {
            graph
                .nodes
                .get(&task.target.project)?
                .targets
                .get(&task.target.target)
        })
        .is_some_and(|target| target.executor.as_deref() == Some("nx:noop"))
}

fn dependencies_of<'a>(task_graph: &'a TaskGraph, id: &str) -> Vec<&'a str> {
    [
        task_graph.dependencies.get(id),
        task_graph.continuous_dependencies.get(id),
    ]
    .into_iter()
    .flatten()
    .flatten()
    .filter_map(|edge| task_graph.tasks.get_key_value(&edge.id))
    .map(|(id, _)| id.as_str())
    .collect()
}
