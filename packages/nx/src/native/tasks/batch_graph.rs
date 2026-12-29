use std::collections::HashSet;

use crate::native::tasks::graph::{IndexedTaskGraph, TaskIdx};
use crate::native::tasks::types::TaskGraphEdge;

/// `Batch.taskGraph`: edges are aligned with `tasks`
#[derive(Debug, Clone)]
pub struct BatchGraph {
    pub id: String,
    pub executor_name: String,
    pub tasks: Vec<TaskIdx>,
    pub dependencies: Vec<Vec<TaskGraphEdge>>,
    pub continuous_dependencies: Vec<Vec<TaskGraphEdge>>,
    pub roots: Vec<TaskIdx>,
}

impl BatchGraph {
    fn position(&self, graph: &IndexedTaskGraph, id: &str) -> Option<usize> {
        let idx = graph.idx(id)?;
        self.tasks.iter().position(|&t| t == idx)
    }

    /// `removeTasksFromTaskGraph`: roots become every task left without edges
    pub fn without(&self, graph: &IndexedTaskGraph, removed: &HashSet<TaskIdx>) -> Self {
        let keeps = |e: &TaskGraphEdge| graph.idx(&e.id).is_none_or(|t| !removed.contains(&t));
        let mut out = Self {
            id: self.id.clone(),
            executor_name: self.executor_name.clone(),
            tasks: vec![],
            dependencies: vec![],
            continuous_dependencies: vec![],
            roots: vec![],
        };
        for (i, &t) in self.tasks.iter().enumerate() {
            if removed.contains(&t) {
                continue;
            }
            let deps: Vec<TaskGraphEdge> = self.dependencies[i]
                .iter()
                .filter(|e| keeps(e))
                .cloned()
                .collect();
            let cont: Vec<TaskGraphEdge> = self.continuous_dependencies[i]
                .iter()
                .filter(|e| keeps(e))
                .cloned()
                .collect();
            if deps.is_empty() && cont.is_empty() {
                out.roots.push(t);
            }
            out.tasks.push(t);
            out.dependencies.push(deps);
            out.continuous_dependencies.push(cont);
        }
        out
    }

    /// `walkTaskGraph`'s waves of roots. They depend only on the graph, so
    /// they are worked out up front.
    pub fn levels(&self, graph: &IndexedTaskGraph) -> Vec<Vec<TaskIdx>> {
        let n = self.tasks.len();
        let mut in_degree: Vec<usize> = (0..n)
            .map(|i| self.dependencies[i].len() + self.continuous_dependencies[i].len())
            .collect();
        let mut reversed: Vec<Vec<usize>> = vec![vec![]; n];
        for edges in [&self.dependencies, &self.continuous_dependencies] {
            for (i, deps) in edges.iter().enumerate() {
                for dep in deps {
                    if let Some(d) = self.position(graph, &dep.id) {
                        reversed[d].push(i);
                    }
                }
            }
        }
        let mut levels = vec![];
        let mut current: Vec<usize> = self
            .roots
            .iter()
            .filter_map(|&t| self.tasks.iter().position(|&x| x == t))
            .collect();
        while !current.is_empty() {
            let mut next = vec![];
            for &i in &current {
                for &d in &reversed[i] {
                    in_degree[d] -= 1;
                    if in_degree[d] == 0 {
                        next.push(d);
                    }
                }
            }
            levels.push(current.iter().map(|&i| self.tasks[i]).collect());
            current = next;
        }
        levels
    }

    pub(in crate::native::tasks) fn deps_of(
        &self,
        graph: &IndexedTaskGraph,
        t: TaskIdx,
    ) -> Vec<TaskIdx> {
        let i = self
            .tasks
            .iter()
            .position(|&x| x == t)
            .expect("a batch task");
        self.dependencies[i]
            .iter()
            .filter_map(|e| graph.idx(&e.id))
            .collect()
    }
}
