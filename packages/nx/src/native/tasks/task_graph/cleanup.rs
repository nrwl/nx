//! `filterDummyTasks` of `tasks-runner/create-task-graph.ts`: a task that
//! reached others through placeholders depends on them directly, unless that
//! edge would close a cycle.

use std::collections::HashMap;

use hashbrown::HashSet;
use indexmap::{IndexMap, IndexSet};
use petgraph::acyclic::Acyclic;
use petgraph::algo::{condensation, tarjan_scc};
use petgraph::data::Build;
use petgraph::graph::{DiGraph, NodeIndex};

use super::walk::Edge;

/// For each task that depended on a placeholder, what it depended on before
type Direct = IndexMap<usize, IndexSet<usize>>;

/// Cycles are broken across all the graphs together, as the task graph's
/// cycle check walks them.
pub(super) fn remove_placeholders(
    ids: &[&str],
    is_placeholder: &[bool],
    graphs: &mut [&mut Vec<Vec<Edge>>],
) {
    let direct: Vec<Direct> = graphs
        .iter_mut()
        .map(|graph| resolve_placeholders(is_placeholder, graph))
        .collect();
    drop_edges_closing_cycles(ids, is_placeholder, graphs, &direct);
}

/// `resolveDummyTasks`
fn resolve_placeholders(is_placeholder: &[bool], graph: &mut Vec<Vec<Edge>>) -> Direct {
    let resolved: Vec<_> = (0..graph.len())
        .filter(|task| !is_placeholder[*task])
        .map(|task| {
            let edges = &graph[task];
            let direct = edges
                .iter()
                .any(|edge| is_placeholder[edge.to])
                .then(|| edges.iter().map(|edge| edge.to).collect::<IndexSet<_>>());
            (
                task,
                direct,
                merge_edges(behind_placeholders(task, graph, is_placeholder)),
            )
        })
        .collect();
    let mut direct = Direct::new();
    for edges in graph.iter_mut() {
        edges.clear();
    }
    for (task, was, edges) in resolved {
        graph[task] = edges;
        if let Some(was) = was {
            direct.insert(task, was);
        }
    }
    direct
}

/// `getNonDummyDeps` over each edge of `task`: the tasks behind its
/// placeholders, in the order a depth-first walk meets them
fn behind_placeholders(task: usize, graph: &[Vec<Edge>], is_placeholder: &[bool]) -> Vec<Edge> {
    let mut found = vec![];
    let mut seen = HashSet::new();
    seen.insert(task);
    let mut stack = vec![graph[task].iter()];
    while let Some(edges) = stack.last_mut() {
        let Some(edge) = edges.next() else {
            stack.pop();
            continue;
        };
        if seen.contains(&edge.to) {
            continue;
        }
        if !is_placeholder[edge.to] {
            found.push(*edge);
            continue;
        }
        seen.insert(edge.to);
        stack.push(graph[edge.to].iter());
    }
    found
}

/// A task reached by several edges waits for ready when any of them does, and
/// keeps its inputs unless all of them opt out
fn merge_edges(edges: Vec<Edge>) -> Vec<Edge> {
    let mut merged: IndexMap<usize, Edge> = IndexMap::with_capacity(edges.len());
    for edge in edges {
        merged
            .entry(edge.to)
            .and_modify(|seen| {
                seen.wait_for_ready |= edge.wait_for_ready;
                seen.inputs_off &= edge.inputs_off;
            })
            .or_insert(edge);
    }
    merged.into_values().collect()
}

/// `dropEdgesClosingCycles`: an edge reached through placeholders is kept
/// unless it closes a cycle. A cycle of direct edges is left for the task
/// graph's cycle check.
fn drop_edges_closing_cycles(
    ids: &[&str],
    is_placeholder: &[bool],
    graphs: &mut [&mut Vec<Vec<Edge>>],
    direct: &[Direct],
) {
    if direct.iter().all(Direct::is_empty) {
        return;
    }
    let component = components(is_placeholder, graphs);
    let in_component =
        |task: usize, of: usize| component[task].is_some() && component[task] == component[of];

    let mut sources = IndexSet::new();
    for (graph, direct) in graphs.iter().zip(direct) {
        for (from, was) in direct {
            if graph[*from]
                .iter()
                .any(|edge| !was.contains(&edge.to) && in_component(edge.to, *from))
            {
                sources.insert(*from);
            }
        }
    }
    if sources.is_empty() {
        return;
    }

    // A path between two tasks of one component never leaves it
    let touched: HashSet<_> = sources.iter().map(|from| component[*from]).collect();
    let mut fixed: IndexMap<usize, Vec<usize>> = IndexMap::new();
    for (graph, direct) in graphs.iter().zip(direct) {
        for from in (0..graph.len()).filter(|task| !is_placeholder[*task]) {
            if !touched.contains(&component[from]) {
                continue;
            }
            let to: Vec<usize> = match direct.get(&from) {
                Some(was) => was.iter().copied().collect(),
                None => graph[from].iter().map(|edge| edge.to).collect(),
            };
            for to in to.into_iter().filter(|to| in_component(*to, from)) {
                fixed.entry(from).or_default().push(to);
            }
        }
    }

    // Sorted as JS sorts strings, so the edges kept don't depend on which
    // tasks the run started from
    let mut order: Vec<usize> = sources.into_iter().collect();
    order.sort_by(|a, b| ids[*a].encode_utf16().cmp(ids[*b].encode_utf16()));

    let mut acyclic = AcyclicTasks::new(&fixed);
    for from in order {
        for (graph, direct) in graphs.iter_mut().zip(direct) {
            let Some(was) = direct.get(&from) else {
                continue;
            };
            graph[from].retain(|edge| {
                was.contains(&edge.to)
                    || !in_component(edge.to, from)
                    || acyclic.add_edge(from, edge.to)
            });
        }
    }
}

/// Each task's strongly connected component in the graphs' union
fn components(is_placeholder: &[bool], graphs: &[&mut Vec<Vec<Edge>>]) -> Vec<Option<usize>> {
    let mut union = DiGraph::<(), (), u32>::with_capacity(is_placeholder.len(), 0);
    for _ in is_placeholder {
        union.add_node(());
    }
    for graph in graphs {
        for (from, edges) in graph.iter().enumerate() {
            for edge in edges {
                union.add_edge(NodeIndex::new(from), NodeIndex::new(edge.to), ());
            }
        }
    }
    let mut component = vec![None; is_placeholder.len()];
    for (number, members) in tarjan_scc(&union).into_iter().enumerate() {
        for member in members {
            if !is_placeholder[member.index()] {
                component[member.index()] = Some(number);
            }
        }
    }
    component
}

/// JS's `AcyclicGraph`: the cycles it starts with count as one node each, and
/// an edge is added unless it would close a new cycle
struct AcyclicTasks {
    graph: Acyclic<DiGraph<(), (), u32>>,
    node: HashMap<usize, NodeIndex>,
}

impl AcyclicTasks {
    fn new(edges: &IndexMap<usize, Vec<usize>>) -> Self {
        let mut tasks: IndexSet<usize> = IndexSet::new();
        let mut graph = DiGraph::<usize, (), u32>::new();
        let mut index = |task: usize, graph: &mut DiGraph<usize, (), u32>| {
            let (i, new) = tasks.insert_full(task);
            if new {
                graph.add_node(task);
            }
            NodeIndex::new(i)
        };
        for (from, to) in edges {
            let from = index(*from, &mut graph);
            for to in to {
                let to = index(*to, &mut graph);
                graph.add_edge(from, to, ());
            }
        }
        let condensed = condensation(graph, true);
        let mut node = HashMap::new();
        for component in condensed.node_indices() {
            for task in &condensed[component] {
                node.insert(*task, component);
            }
        }
        let graph = Acyclic::try_from_graph(condensed.map(|_, _| (), |_, _| ()))
            .unwrap_or_else(|_| unreachable!("a condensation has no cycles"));
        Self { graph, node }
    }

    fn node(&mut self, task: usize) -> NodeIndex {
        match self.node.get(&task) {
            Some(node) => *node,
            None => {
                let node = Build::add_node(&mut self.graph, ());
                self.node.insert(task, node);
                node
            }
        }
    }

    /// @returns whether the edge was added
    fn add_edge(&mut self, from: usize, to: usize) -> bool {
        let (from, to) = (self.node(from), self.node(to));
        from != to && self.graph.try_add_edge(from, to, ()).is_ok()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn edge(to: usize) -> Edge {
        Edge {
            to,
            wait_for_ready: false,
            inputs_off: false,
        }
    }

    fn targets(edges: &[Edge]) -> Vec<usize> {
        edges.iter().map(|edge| edge.to).collect()
    }

    #[test]
    fn a_task_depends_on_what_its_placeholder_reaches() {
        // 0 -> 1 (placeholder) -> 2, 3
        let mut graph = vec![vec![edge(1)], vec![edge(2), edge(3)], vec![], vec![]];
        remove_placeholders(
            &["a", "p", "b", "c"],
            &[false, true, false, false],
            &mut [&mut graph],
        );
        assert_eq!(targets(&graph[0]), [2, 3]);
        assert!(graph[1].is_empty());
    }

    #[test]
    fn an_edge_through_a_placeholder_does_not_close_a_cycle() {
        // 0 -> 1 (placeholder) -> 2, and 2 -> 0 directly
        let mut graph = vec![vec![edge(1)], vec![edge(2)], vec![edge(0)]];
        remove_placeholders(&["a", "p", "b"], &[false, true, false], &mut [&mut graph]);
        assert!(graph[0].is_empty());
        assert_eq!(targets(&graph[2]), [0]);
    }

    #[test]
    fn merged_edges_wait_when_any_does_and_keep_inputs_unless_all_opt_out() {
        let merged = merge_edges(vec![
            Edge {
                to: 1,
                wait_for_ready: false,
                inputs_off: true,
            },
            Edge {
                to: 1,
                wait_for_ready: true,
                inputs_off: false,
            },
        ]);
        assert_eq!(
            merged,
            [Edge {
                to: 1,
                wait_for_ready: true,
                inputs_off: false
            }]
        );
    }
}
