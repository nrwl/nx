use std::collections::{HashMap, HashSet, VecDeque};

use anyhow::bail;
use fixedbitset::FixedBitSet;
use petgraph::Direction::{Incoming, Outgoing};
use petgraph::graph::DiGraph;
use petgraph::visit::EdgeRef;

use crate::native::config::project::UltracacheMode;
use crate::native::tasks::types::{Task, TaskGraph, TaskGraphEdge};

pub type TaskIdx = petgraph::graph::NodeIndex;

/// A value for each task, indexed by `TaskIdx`
#[derive(Debug, Clone, Default, PartialEq)]
pub struct PerTask<T>(pub Vec<T>);

impl<T> std::ops::Index<TaskIdx> for PerTask<T> {
    type Output = T;

    fn index(&self, idx: TaskIdx) -> &T {
        &self.0[idx.index()]
    }
}

impl<T> std::ops::IndexMut<TaskIdx> for PerTask<T> {
    fn index_mut(&mut self, idx: TaskIdx) -> &mut T {
        &mut self.0[idx.index()]
    }
}

impl<T> std::ops::Deref for PerTask<T> {
    type Target = Vec<T>;

    fn deref(&self) -> &Vec<T> {
        &self.0
    }
}

impl<T> FromIterator<T> for PerTask<T> {
    fn from_iter<I: IntoIterator<Item = T>>(iter: I) -> Self {
        Self(iter.into_iter().collect())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EdgeKind {
    Dependency,
    Continuous,
}

/// An edge from a task to one it depends on
#[derive(Debug)]
pub struct Dependency {
    pub kind: EdgeKind,
    pub edge: TaskGraphEdge,
}

/// Petgraph lists a node's edges newest first, so walks that need JS's order
/// reverse them: a task's edges come in its own order, and its dependents by
/// task, dependency edges before continuous ones, as `calculateReverseDeps`.
#[derive(Debug, Default)]
pub struct IndexedTaskGraph {
    graph: DiGraph<Task, Dependency>,
    pub index: HashMap<String, TaskIdx>,
    pub roots: Vec<TaskIdx>,
}

impl std::ops::Index<TaskIdx> for IndexedTaskGraph {
    type Output = Task;

    fn index(&self, idx: TaskIdx) -> &Task {
        &self.graph[idx]
    }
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
        let edges = dependencies
            .iter()
            .chain(&continuous_dependencies)
            .map(Vec::len)
            .sum();
        let mut graph = DiGraph::with_capacity(tasks.len(), edges);
        let mut index = HashMap::with_capacity(tasks.len());
        for task in tasks {
            index.insert(task.id.clone(), TaskIdx::new(graph.node_count()));
            graph.add_node(task);
        }
        for (kind, all) in [
            (EdgeKind::Dependency, dependencies),
            (EdgeKind::Continuous, continuous_dependencies),
        ] {
            for (task, edges) in all.into_iter().enumerate() {
                for edge in edges {
                    let Some(&dep) = index.get(&edge.id) else {
                        bail!("Task graph has an edge to unknown task \"{}\"", edge.id);
                    };
                    graph.add_edge(TaskIdx::new(task), dep, Dependency { kind, edge });
                }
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
            graph,
            index,
            roots,
        })
    }

    pub fn len(&self) -> usize {
        self.graph.node_count()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    pub fn idx(&self, id: &str) -> Option<TaskIdx> {
        self.index.get(id).copied()
    }

    pub fn id(&self, idx: TaskIdx) -> &str {
        &self.graph[idx].id
    }

    /// Every task, in order
    pub fn tasks(&self) -> impl ExactSizeIterator<Item = &Task> + DoubleEndedIterator + Clone {
        self.graph.raw_nodes().iter().map(|n| &n.weight)
    }

    /// Every task's index, in order
    pub fn indices(&self) -> impl ExactSizeIterator<Item = TaskIdx> + DoubleEndedIterator + Clone {
        self.graph.node_indices()
    }

    /// A task's edges of one kind, in its own order
    pub fn edges(&self, idx: TaskIdx, kind: EdgeKind) -> Vec<(TaskIdx, &TaskGraphEdge)> {
        let mut edges: Vec<_> = self
            .graph
            .edges_directed(idx, Outgoing)
            .filter(|e| e.weight().kind == kind)
            .map(|e| (e.target(), &e.weight().edge))
            .collect();
        edges.reverse();
        edges
    }

    /// The tasks a task depends on through edges of one kind; order aside
    pub fn deps(&self, idx: TaskIdx, kind: EdgeKind) -> impl Iterator<Item = TaskIdx> + '_ {
        self.graph
            .edges_directed(idx, Outgoing)
            .filter(move |e| e.weight().kind == kind)
            .map(|e| e.target())
    }

    /// `calculateReverseDeps`: dependents through either edge kind, one entry
    /// per edge, in JS's order
    pub fn dependents(&self, idx: TaskIdx) -> Vec<TaskIdx> {
        let mut dependents: Vec<_> = self
            .graph
            .edges_directed(idx, Incoming)
            .map(|e| e.source())
            .collect();
        dependents.reverse();
        dependents
    }

    pub fn has_dependents(&self, idx: TaskIdx) -> bool {
        self.graph.edges_directed(idx, Incoming).next().is_some()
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
            if is_noop(&self.graph[task]) {
                let edges = self.edges(task, EdgeKind::Dependency).into_iter();
                let edges = edges.chain(self.edges(task, EdgeKind::Continuous));
                queue.extend(edges.map(|(_, e)| e.id.clone()));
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
    removed: FixedBitSet,
    remaining: usize,
    /// Edges of either kind to tasks not yet removed
    open_edges: Vec<usize>,
    /// The graph's own `roots`, which stand until the first removal
    explicit_roots: Option<Vec<TaskIdx>>,
}

impl RemainingGraph {
    pub fn new(graph: &IndexedTaskGraph) -> Self {
        Self {
            removed: FixedBitSet::with_capacity(graph.len()),
            remaining: graph.len(),
            open_edges: graph
                .indices()
                .map(|i| graph.graph.edges_directed(i, Outgoing).count())
                .collect(),
            explicit_roots: Some(graph.roots.clone()),
        }
    }

    pub fn contains(&self, idx: TaskIdx) -> bool {
        !self.removed[idx.index()]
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
            if self.removed.put(idx.index()) {
                continue;
            }
            self.remaining -= 1;
            for e in graph.graph.edges_directed(idx, Incoming) {
                self.open_edges[e.source().index()] -= 1;
            }
        }
    }

    pub fn roots(&self) -> Vec<TaskIdx> {
        match &self.explicit_roots {
            Some(roots) => roots.clone(),
            None => self
                .removed
                .zeroes()
                .filter(|&i| self.open_edges[i] == 0)
                .map(TaskIdx::new)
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
        let kind = if continuous {
            EdgeKind::Continuous
        } else {
            EdgeKind::Dependency
        };
        graph
            .edges(idx, kind)
            .into_iter()
            .filter(|(t, _)| self.contains(*t))
            .map(|(_, e)| e.clone())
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
    fn lists_dependents_in_calculate_reverse_deps_order() {
        let ids = ["app:c", "lib:build", "app:a", "app:b"];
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
                edges(&[]),
                edges(&["lib:build"]),
                edges(&["lib:build"]),
            ],
            vec![edges(&["lib:build"]), edges(&[]), edges(&[]), edges(&[])],
        )
        .unwrap();
        // Discrete dependents in task order, then continuous ones: the order
        // a failure skips them and the schedule frees them
        let dependents: Vec<&str> = graph
            .dependents(graph.idx("lib:build").unwrap())
            .into_iter()
            .map(|t| graph.id(t))
            .collect();
        assert_eq!(dependents, ["app:a", "app:b", "app:c"]);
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
