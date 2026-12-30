//! `normalizeProjectNodes` in project-graph/utils/normalize-project-nodes.ts
//! and `assertWorkspaceValidity` in utils/assert-workspace-validity.ts.

use indexmap::IndexMap;
use std::path::Path;

use super::builder::GraphBuilder;
use crate::native::config::project::{ProjectConfiguration, ProjectType};
use crate::native::ipc::relayed::Relayed;
use crate::native::ipc::value::DaemonValue;
use crate::native::project_graph::{ProjectGraphProjectNode, ProjectNodeType as NodeType};
use crate::native::utils::{MatchRules, MatchableProjects, find_matching_projects};

pub type Projects = IndexMap<String, ProjectConfiguration>;

impl MatchableProjects for Projects {
    fn names(&self) -> Vec<&str> {
        self.keys().map(String::as_str).collect()
    }

    fn key(&self, name: &str) -> Option<&str> {
        self.get_key_value(name).map(|(k, _)| k.as_str())
    }

    fn root(&self, name: &str) -> Option<&str> {
        self.get(name).map(|p| p.root.as_str())
    }

    fn tags(&self, name: &str) -> &[String] {
        self.get(name)
            .and_then(|p| p.tags.as_deref())
            .unwrap_or_default()
    }
}

/// What pattern matching reads of a project.
struct MatchNode {
    root: String,
    tags: Vec<String>,
}

impl MatchableProjects for IndexMap<String, MatchNode> {
    fn names(&self) -> Vec<&str> {
        self.keys().map(String::as_str).collect()
    }

    fn key(&self, name: &str) -> Option<&str> {
        self.get_key_value(name).map(|(k, _)| k.as_str())
    }

    fn root(&self, name: &str) -> Option<&str> {
        self.get(name).map(|p| p.root.as_str())
    }

    fn tags(&self, name: &str) -> &[String] {
        self.get(name)
            .map(|p| p.tags.as_slice())
            .unwrap_or_default()
    }
}

/// Expands each project's implicit dependencies, defaults its targets, and
/// adds its node.
pub fn normalize_project_nodes(
    projects: &mut Projects,
    workspace_root: &str,
    builder: &mut GraphBuilder,
) -> anyhow::Result<()> {
    // Sorted so expanded implicit dependencies, and the project hashes that
    // include them, do not depend on discovery order.
    let mut sorted: IndexMap<String, MatchNode> = projects
        .iter()
        .map(|(name, project)| {
            let node = MatchNode {
                root: project.root.clone(),
                tags: project.tags.clone().unwrap_or_default(),
            };
            (name.clone(), node)
        })
        .collect();
    sorted.sort_keys();

    let mut to_add = Vec::with_capacity(projects.len());
    for name in sorted.keys() {
        let project = projects
            .get_mut(name)
            .expect("sorted holds the same projects");
        project.implicit_dependencies = Some(normalize_implicit_dependencies(
            name,
            project.implicit_dependencies.as_deref(),
            &sorted,
        )?);
        project.targets.get_or_insert_with(IndexMap::new);

        let kind = project_type(name, project, workspace_root);
        let mut data = project.clone();
        data.tags.get_or_insert_with(Vec::new);
        to_add.push((kind, name.clone(), data));
    }

    // Longer roots first, as the TS sort intends.
    to_add.sort_by(|(_, _, a), (_, _, b)| {
        let (a, b) = (&a.root, &b.root);
        match (a.is_empty(), b.is_empty()) {
            (true, false) => std::cmp::Ordering::Less,
            (false, true) => std::cmp::Ordering::Greater,
            _ => b.len().cmp(&a.len()),
        }
    });

    for (kind, name, data) in to_add {
        builder.add_node(ProjectGraphProjectNode {
            kind,
            name,
            data: Relayed::of(&data)?,
        })?;
    }
    Ok(())
}

/// `normalizeImplicitDependencies`: positive patterns become the project
/// names they select, and `!` patterns stay as `!name` so they can remove an
/// edge a plugin found.
fn normalize_implicit_dependencies(
    source: &str,
    implicit_dependencies: Option<&[String]>,
    projects: &impl MatchableProjects,
) -> anyhow::Result<Vec<String>> {
    let Some(implicit_dependencies) = implicit_dependencies.filter(|d| !d.is_empty()) else {
        return Ok(Vec::new());
    };
    let (negative, positive): (Vec<&str>, Vec<&str>) = implicit_dependencies
        .iter()
        .map(String::as_str)
        .partition(|d| d.starts_with('!'));

    let mut deps: Vec<String> = if positive.is_empty() {
        Vec::new()
    } else {
        let patterns: Vec<&str> = positive.iter().chain(&negative).copied().collect();
        find_matching_projects(&patterns, projects, MatchRules::TypeScript)?
            .into_iter()
            .filter(|name| *name != source)
            .map(String::from)
            .collect()
    };

    let excluded: Vec<&str> = negative.iter().map(|d| &d[1..]).collect();
    deps.extend(
        find_matching_projects(&excluded, projects, MatchRules::TypeScript)?
            .into_iter()
            .map(|name| format!("!{name}")),
    );
    Ok(deps)
}

/// `getProjectType` in normalize-project-nodes.ts.
fn project_type(name: &str, project: &ProjectConfiguration, workspace_root: &str) -> NodeType {
    if project.project_type == Some(ProjectType::Library) {
        return NodeType::Lib;
    }
    // Any other type is an application, known or not.
    if project.project_type.is_some() || project.rest.get("projectType").is_some_and(is_truthy) {
        return if name.ends_with("-e2e") || name == "e2e" {
            NodeType::E2e
        } else {
            NodeType::App
        };
    }

    let project_root = Path::new(workspace_root).join(&project.root);
    if project_root.join("tsconfig.lib.json").exists() {
        return NodeType::Lib;
    }
    if project_root.join("tsconfig.app.json").exists() {
        return NodeType::App;
    }

    let Ok(contents) = std::fs::read_to_string(project_root.join("package.json")) else {
        return NodeType::Lib;
    };
    let Ok(DaemonValue::Object(package_json)) = serde_json::from_str::<DaemonValue>(&contents)
    else {
        return NodeType::Lib;
    };
    let declares_entry = ["exports", "main", "module", "bin"]
        .iter()
        .any(|field| package_json.get(*field).is_some_and(is_truthy));
    if declares_entry {
        NodeType::Lib
    } else {
        NodeType::App
    }
}

fn is_truthy(value: &DaemonValue) -> bool {
    match value {
        DaemonValue::Null => false,
        DaemonValue::Bool(b) => *b,
        DaemonValue::Number(n) => *n != 0.0 && !n.is_nan(),
        DaemonValue::String(s) => !s.is_empty(),
        _ => true,
    }
}

/// The message of the `WorkspaceValidityError` `assertWorkspaceValidity`
/// throws, or `None` when every implicit dependency resolves.
pub fn workspace_validity_error(projects: &Projects) -> anyhow::Result<Option<String>> {
    let mut invalid: Vec<(&str, Vec<&str>)> = Vec::new();
    for (name, project) in projects {
        let Some(implicit_dependencies) = &project.implicit_dependencies else {
            continue;
        };
        let mut unresolved = Vec::new();
        for implicit in implicit_dependencies {
            let project_name = implicit.strip_prefix('!').unwrap_or(implicit);
            // Cross-workspace references resolve elsewhere.
            if project_name.starts_with("nx-cloud:") {
                continue;
            }
            if !projects.contains_key(project_name)
                && find_matching_projects(&[implicit.as_str()], projects, MatchRules::TypeScript)?
                    .is_empty()
            {
                unresolved.push(implicit.as_str());
            }
        }
        if !unresolved.is_empty() {
            invalid.push((name, unresolved));
        }
    }

    if invalid.is_empty() {
        return Ok(None);
    }
    let mut message =
        String::from("The following implicitDependencies point to non-existent project(s):\n");
    message.push_str(
        &invalid
            .iter()
            .map(|(name, unresolved)| {
                let lines: Vec<String> = unresolved.iter().map(|p| format!("    {p}")).collect();
                format!("  {name}\n{}", lines.join("\n"))
            })
            .collect::<Vec<_>>()
            .join("\n\n"),
    );
    Ok(Some(message))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn implicit_dependencies(patterns: Option<&[&str]>) -> Vec<String> {
        let projects: IndexMap<String, MatchNode> = [
            ("a", vec!["api", "theme2"]),
            ("b", vec!["ui"]),
            ("b-1", vec![]),
            ("c", vec!["api"]),
            ("test-project", vec!["api", "theme1"]),
        ]
        .into_iter()
        .map(|(name, tags)| {
            let node = MatchNode {
                root: format!("lib/{name}"),
                tags: tags.into_iter().map(String::from).collect(),
            };
            (name.to_string(), node)
        })
        .collect();
        let patterns: Option<Vec<String>> =
            patterns.map(|p| p.iter().map(|p| p.to_string()).collect());
        normalize_implicit_dependencies("test-project", patterns.as_deref(), &projects).unwrap()
    }

    #[test]
    fn expands_a_wildcard_to_every_other_project() {
        assert_eq!(implicit_dependencies(Some(&["*"])), ["a", "b", "b-1", "c"]);
    }

    #[test]
    fn treats_absent_implicit_dependencies_as_none() {
        assert!(implicit_dependencies(None).is_empty());
    }

    #[test]
    fn expands_a_name_glob() {
        assert_eq!(implicit_dependencies(Some(&["b*"])), ["b", "b-1"]);
    }

    #[test]
    fn keeps_a_negated_project_so_its_edge_can_be_removed() {
        assert_eq!(
            implicit_dependencies(Some(&["*", "!a"])),
            ["b", "b-1", "c", "!a"]
        );
    }

    #[test]
    fn expands_a_negated_tag_without_selecting_any_project() {
        assert_eq!(
            implicit_dependencies(Some(&["!tag:api"])),
            ["!a", "!c", "!test-project"]
        );
    }
}
