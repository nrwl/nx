use crate::native::project_graph::hashing::HashingProjectGraph;
use hashbrown::HashSet;

pub(super) fn find_all_project_node_dependencies<'a>(
    parent_node_name: &str,
    project_graph: &'a HashingProjectGraph,
    exclude_external_dependencies: bool,
) -> Vec<&'a String> {
    let mut dependent_node_names = HashSet::new();
    collect_dependent_project_node_names(
        project_graph,
        parent_node_name,
        &mut dependent_node_names,
        exclude_external_dependencies,
    );
    dependent_node_names.into_iter().collect()
}

fn collect_dependent_project_node_names<'a>(
    project_graph: &'a HashingProjectGraph,
    parent_node_name: &str,
    dependent_node_names: &mut HashSet<&'a String>,
    exclude_external_dependencies: bool,
) {
    let Some(dependencies) = project_graph.dependencies.get(parent_node_name) else {
        return;
    };

    for dependency in dependencies {
        // skip dependencies already added (avoid circular dependencies)
        if dependent_node_names.contains(dependency) {
            continue;
        }

        if exclude_external_dependencies && project_graph.external_nodes.contains_key(dependency) {
            continue;
        }

        dependent_node_names.insert(dependency);
        collect_dependent_project_node_names(
            project_graph,
            dependency,
            dependent_node_names,
            exclude_external_dependencies,
        );
    }
}

/// `path.posix.normalize`
pub(super) fn posix_normalize(path: &str) -> String {
    if path.is_empty() {
        return ".".into();
    }
    let absolute = path.starts_with('/');
    let mut segments: Vec<&str> = vec![];
    for segment in path.split('/') {
        match segment {
            "" | "." => {}
            ".." if segments.last().is_some_and(|s| *s != "..") => {
                segments.pop();
            }
            ".." if !absolute => segments.push(".."),
            ".." => {}
            segment => segments.push(segment),
        }
    }
    let mut out = segments.join("/");
    if out.is_empty() && !absolute {
        out = ".".into();
    }
    if !out.is_empty() && path.ends_with('/') {
        out.push('/');
    }
    if absolute { format!("/{out}") } else { out }
}
