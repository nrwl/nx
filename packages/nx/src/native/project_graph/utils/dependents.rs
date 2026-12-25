use std::collections::{HashMap, HashSet};

use crate::native::project_graph::hashing::HashingProjectGraph;

/// `findAllProjectNodeDependencies(project, reverse(graph)).length` for each
/// project: how many projects depend on it, directly or not. A project in a
/// cycle counts itself.
pub fn count_dependents<'a>(
    graph: &HashingProjectGraph,
    projects: impl IntoIterator<Item = &'a str>,
) -> HashMap<String, f64> {
    let mut dependents: HashMap<&str, Vec<&str>> = HashMap::new();
    for (source, targets) in &graph.dependencies {
        for target in targets {
            dependents.entry(target).or_default().push(source);
        }
    }
    let mut counts = HashMap::new();
    for project in projects {
        if counts.contains_key(project) {
            continue;
        }
        let mut seen: HashSet<&str> = HashSet::new();
        let mut stack = vec![project];
        while let Some(p) = stack.pop() {
            for &d in dependents.get(p).into_iter().flatten() {
                // External nodes are skipped, and not walked through
                if graph.nodes.contains_key(d) && seen.insert(d) {
                    stack.push(d);
                }
            }
        }
        counts.insert(project.to_string(), seen.len() as f64);
    }
    counts
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::native::project_graph::hashing::{ExternalNode, Project};

    fn graph(edges: &[(&str, &[&str])]) -> HashingProjectGraph {
        let mut graph = HashingProjectGraph::default();
        for (source, targets) in edges {
            for name in std::iter::once(source).chain(targets.iter()) {
                if name.starts_with("npm:") {
                    graph.external_nodes.insert(
                        name.to_string(),
                        ExternalNode {
                            r#type: None,
                            package_name: None,
                            version: String::new(),
                            hash: None,
                        },
                    );
                } else {
                    graph
                        .nodes
                        .entry(name.to_string())
                        .or_insert_with(Project::default);
                }
            }
            graph.dependencies.insert(
                source.to_string(),
                targets.iter().map(|t| t.to_string()).collect(),
            );
        }
        graph
    }

    #[test]
    fn counts_direct_and_indirect_dependents() {
        let graph = graph(&[
            ("app", &["ui", "npm:react"]),
            ("ui", &["utils"]),
            ("utils", &[]),
        ]);
        let counts = count_dependents(&graph, ["utils", "ui", "app", "utils"]);
        assert_eq!(
            counts,
            HashMap::from([
                ("utils".into(), 2.0),
                ("ui".into(), 1.0),
                ("app".into(), 0.0)
            ])
        );
    }

    #[test]
    fn skips_external_nodes() {
        let graph = graph(&[
            ("npm:a", &["npm:b"]),
            ("npm:c", &["app"]),
            ("app", &["npm:b"]),
            ("lib", &["app"]),
        ]);
        assert_eq!(count_dependents(&graph, ["app"])["app"], 1.0);
    }

    #[test]
    fn counts_itself_in_a_cycle() {
        let graph = graph(&[("a", &["b"]), ("b", &["a"])]);
        assert_eq!(count_dependents(&graph, ["a"])["a"], 2.0);
    }
}
