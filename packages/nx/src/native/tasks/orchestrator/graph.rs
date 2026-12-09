use std::collections::{HashMap, HashSet, VecDeque};

use anyhow::bail;

use crate::native::tasks::types::{Task, TaskGraph, TaskGraphEdge, UltracacheMode};

pub type TaskIdx = usize;

#[derive(Debug, Default)]
pub struct IndexedTaskGraph {
    pub tasks: Vec<Task>,
    pub index: HashMap<String, TaskIdx>,
    pub roots: Vec<TaskIdx>,
    pub deps: Vec<Vec<TaskGraphEdge>>,
    pub continuous_deps: Vec<Vec<TaskGraphEdge>>,
    pub dep_idx: Vec<Vec<TaskIdx>>,
    pub continuous_dep_idx: Vec<Vec<TaskIdx>>,
    /// `calculateReverseDeps`: dependents through either edge kind, one entry per edge
    pub reverse_deps: Vec<Vec<TaskIdx>>,
}

impl IndexedTaskGraph {
    /// Keeps the order of `graph.tasks`, which is JS's `Object.keys(tasks)`: it
    /// decides root order and every tie the scheduler breaks
    pub fn new(graph: TaskGraph) -> anyhow::Result<Self> {
        let TaskGraph {
            roots,
            tasks,
            mut dependencies,
            mut continuous_dependencies,
        } = graph;
        let tasks: Vec<Task> = tasks.into_values().collect();
        let deps = tasks
            .iter()
            .map(|t| dependencies.remove(&t.id).unwrap_or_default())
            .collect();
        let continuous_deps = tasks
            .iter()
            .map(|t| continuous_dependencies.remove(&t.id).unwrap_or_default())
            .collect();
        Self::from_parts(tasks, roots, deps, continuous_deps)
    }

    /// `dependencies` and `continuous_dependencies` are aligned with `tasks`
    pub fn from_parts(
        tasks: Vec<Task>,
        roots: Vec<String>,
        dependencies: Vec<Vec<TaskGraphEdge>>,
        continuous_dependencies: Vec<Vec<TaskGraphEdge>>,
    ) -> anyhow::Result<Self> {
        if dependencies.len() != tasks.len() || continuous_dependencies.len() != tasks.len() {
            bail!("Task graph dependencies are not aligned with its tasks");
        }
        let index: HashMap<String, TaskIdx> = tasks
            .iter()
            .enumerate()
            .map(|(i, t)| (t.id.clone(), i))
            .collect();
        let resolve = |edges: &[TaskGraphEdge]| -> anyhow::Result<Vec<TaskIdx>> {
            edges
                .iter()
                .map(|e| match index.get(&e.id) {
                    Some(i) => Ok(*i),
                    None => bail!("Task graph has an edge to unknown task \"{}\"", e.id),
                })
                .collect()
        };
        let dep_idx = dependencies
            .iter()
            .map(|e| resolve(e))
            .collect::<anyhow::Result<Vec<_>>>()?;
        let continuous_dep_idx = continuous_dependencies
            .iter()
            .map(|e| resolve(e))
            .collect::<anyhow::Result<Vec<_>>>()?;
        let mut reverse_deps = vec![Vec::new(); tasks.len()];
        for (task, deps) in dep_idx.iter().enumerate() {
            for &d in deps {
                reverse_deps[d].push(task);
            }
        }
        for (task, deps) in continuous_dep_idx.iter().enumerate() {
            for &d in deps {
                reverse_deps[d].push(task);
            }
        }
        let roots = roots
            .iter()
            .map(|r| match index.get(r) {
                Some(i) => Ok(*i),
                None => bail!("Task graph root \"{}\" is not one of its tasks", r),
            })
            .collect::<anyhow::Result<Vec<_>>>()?;
        Ok(Self {
            tasks,
            index,
            roots,
            deps: dependencies,
            continuous_deps: continuous_dependencies,
            dep_idx,
            continuous_dep_idx,
            reverse_deps,
        })
    }

    pub fn len(&self) -> usize {
        self.tasks.len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    pub fn idx(&self, id: &str) -> Option<TaskIdx> {
        self.index.get(id).copied()
    }

    pub fn id(&self, idx: TaskIdx) -> &str {
        &self.tasks[idx].id
    }

    /// `expandInitiatingTasksThroughNoop`: each noop gives way to its dependencies
    pub fn expand_through_noop(
        &self,
        ids: impl IntoIterator<Item = String>,
        is_noop: impl Fn(&Task) -> bool,
    ) -> HashSet<String> {
        let mut expanded = HashSet::new();
        let mut visited = HashSet::new();
        let mut queue: VecDeque<String> = ids.into_iter().collect();
        while let Some(id) = queue.pop_front() {
            if !visited.insert(id.clone()) {
                continue;
            }
            let Some(task) = self.idx(&id) else { continue };
            if is_noop(&self.tasks[task]) {
                let edges = self.deps[task].iter().chain(&self.continuous_deps[task]);
                queue.extend(edges.map(|e| e.id.clone()));
            } else {
                expanded.insert(id);
            }
        }
        expanded
    }
}

impl Task {
    /// `task.continuous`, unset meaning false
    pub fn is_continuous(&self) -> bool {
        self.continuous.unwrap_or(false)
    }

    /// Its target's `ultracache.mode` is `off`, so no one hears its pid
    pub fn ultracache_off(&self) -> bool {
        self.ultracache
            .as_ref()
            .is_some_and(|u| u.mode == Some(UltracacheMode::Off))
    }
}

/// The part of a task graph not yet removed, as `removeTasksFromTaskGraph`
/// leaves it after each call. Removals only ever accumulate.
#[derive(Debug, Clone)]
pub struct RemainingGraph {
    removed: Vec<bool>,
    remaining: usize,
    /// Edges of either kind to tasks not yet removed
    open_edges: Vec<usize>,
    /// The graph's own `roots`, which stand until the first removal
    explicit_roots: Option<Vec<TaskIdx>>,
}

impl RemainingGraph {
    pub fn new(graph: &IndexedTaskGraph) -> Self {
        Self {
            removed: vec![false; graph.len()],
            remaining: graph.len(),
            open_edges: (0..graph.len())
                .map(|i| graph.dep_idx[i].len() + graph.continuous_dep_idx[i].len())
                .collect(),
            explicit_roots: Some(graph.roots.clone()),
        }
    }

    pub fn contains(&self, idx: TaskIdx) -> bool {
        !self.removed[idx]
    }

    pub fn len(&self) -> usize {
        self.remaining
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    pub fn remove(&mut self, graph: &IndexedTaskGraph, ids: &[TaskIdx]) {
        // Even a call that removes nothing recomputes the roots in JS
        self.explicit_roots = None;
        for &idx in ids {
            if self.removed[idx] {
                continue;
            }
            self.removed[idx] = true;
            self.remaining -= 1;
            for &dependent in &graph.reverse_deps[idx] {
                self.open_edges[dependent] -= 1;
            }
        }
    }

    pub fn roots(&self) -> Vec<TaskIdx> {
        match &self.explicit_roots {
            Some(roots) => roots.clone(),
            None => (0..self.removed.len())
                .filter(|&i| !self.removed[i] && self.open_edges[i] == 0)
                .collect(),
        }
    }

    /// A task's edges of one kind as the remaining graph holds them
    pub fn edges(
        &self,
        graph: &IndexedTaskGraph,
        idx: TaskIdx,
        continuous: bool,
    ) -> Vec<TaskGraphEdge> {
        let (edges, targets) = if continuous {
            (&graph.continuous_deps[idx], &graph.continuous_dep_idx[idx])
        } else {
            (&graph.deps[idx], &graph.dep_idx[idx])
        };
        edges
            .iter()
            .zip(targets)
            .filter(|(_, t)| !self.removed[**t])
            .map(|(e, _)| e.clone())
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn edges(ids: &[&str]) -> Vec<TaskGraphEdge> {
        ids.iter()
            .map(|id| TaskGraphEdge {
                id: id.to_string(),
                wait_for: None,
                inputs: None,
            })
            .collect()
    }

    #[test]
    fn expands_initiating_noops_as_expand_initiating_tasks_through_noop_does() {
        let ids = [
            "app:dev",
            "app:serve-all",
            "app:serve",
            "app:build",
            "app:watch",
        ];
        let tasks = ids
            .iter()
            .map(|id| Task {
                id: id.to_string(),
                ..Default::default()
            })
            .collect();
        let graph = IndexedTaskGraph::from_parts(
            tasks,
            vec![],
            vec![
                edges(&[]),
                edges(&["app:build"]),
                edges(&[]),
                edges(&[]),
                edges(&[]),
            ],
            vec![
                edges(&["app:serve-all", "app:dev"]),
                edges(&["app:serve", "app:watch"]),
                edges(&[]),
                edges(&[]),
                edges(&[]),
            ],
        )
        .unwrap();
        let noop = |t: &Task| t.id == "app:dev" || t.id == "app:serve-all";
        let mut expanded: Vec<_> = graph
            .expand_through_noop(["app:dev".to_string(), "missing:t".to_string()], noop)
            .into_iter()
            .collect();
        expanded.sort();
        assert_eq!(expanded, ["app:build", "app:serve", "app:watch"]);
        assert!(
            graph
                .expand_through_noop(["app:build".to_string()], noop)
                .contains("app:build")
        );
    }
}
