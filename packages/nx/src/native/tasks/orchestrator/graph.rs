use std::collections::HashMap;

use anyhow::bail;

use crate::native::tasks::types::TaskGraphEdge;

pub type TaskIdx = usize;

/// What the run loop needs to know about a task. The JS `Task` object itself
/// stays in JS, where lifecycles and Nx Cloud read and mutate it.
#[napi(object)]
#[derive(Clone, Debug)]
pub struct OrchestratorTask {
    pub id: String,
    pub project: String,
    pub target: String,
    pub configuration: Option<String>,
    pub project_root: Option<String>,
    pub continuous: bool,
    pub parallelism: bool,
    pub cache: bool,
    pub outputs: Vec<String>,
}

/// A task graph with its task order kept: JS iterates `Object.keys(tasks)`, and
/// that order decides root order and every tie the scheduler breaks.
#[napi(object)]
pub struct OrchestratorTaskGraph {
    pub tasks: Vec<OrchestratorTask>,
    pub roots: Vec<String>,
    /// Aligned with `tasks`
    pub dependencies: Vec<Vec<TaskGraphEdge>>,
    /// Aligned with `tasks`
    pub continuous_dependencies: Vec<Vec<TaskGraphEdge>>,
}

#[derive(Debug, Default)]
pub struct IndexedTaskGraph {
    pub tasks: Vec<OrchestratorTask>,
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
    pub fn new(graph: OrchestratorTaskGraph) -> anyhow::Result<Self> {
        let OrchestratorTaskGraph {
            tasks,
            roots,
            dependencies,
            continuous_dependencies,
        } = graph;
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
