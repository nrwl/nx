use napi::bindgen_prelude::*;
use std::path::{Component, Path};
use tracing::trace;

use super::locators::{AffectedOptions, all_project_names};
use crate::native::glob::build_glob_set;
use crate::native::project_graph::hashing::HashingProjectGraph;

/// A deleted project-configuration file invalidates the whole graph unless the
/// caller opts out: the project it described is gone and has no tasks left to
/// reason about. A modified one needs no handling — it lives under its project
/// root, so `touched_projects` already caught it.
pub(super) fn projects_from_project_glob_changes(
    graph: &HashingProjectGraph,
    touched_files: &[String],
    options: &AffectedOptions,
) -> Result<Vec<String>> {
    if options.project_glob_patterns.is_empty() {
        return Ok(Vec::new());
    }
    // One set per plugin, so a glob one plugin cannot parse leaves the others'
    // deletion detection in place.
    let globs: Vec<_> = options
        .project_glob_patterns
        .iter()
        .filter_map(
            |pattern| match build_glob_set(std::slice::from_ref(pattern)) {
                Ok(glob) => Some(glob),
                Err(_) => {
                    trace!("ignoring unparseable plugin createNodes glob: {pattern}");
                    None
                }
            },
        )
        .collect();
    let workspace_root = Path::new(&options.workspace_root);

    // Matched and stat'd raw: normalizing `C:\etc\project.json` would match a
    // glob and stat `/etc/project.json`.
    for file in touched_files {
        if is_rooted(file) || !globs.iter().any(|glob| glob.is_match(file)) {
            continue;
        }
        if workspace_root.join(file).exists() {
            continue;
        }
        if options.project_deletion_affects_all_projects {
            return Ok(all_project_names(graph));
        }
    }

    Ok(Vec::new())
}

/// A rooted path is outside the workspace, and joining it would replace the
/// root. Glob matching cannot rule it out on Windows, which reads `\` as a
/// separator.
fn is_rooted(file: &str) -> bool {
    matches!(
        Path::new(file).components().next(),
        Some(Component::Prefix(_) | Component::RootDir)
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::native::test_utils::{files, graph, project};

    fn glob_options(deletion_affects_all: bool) -> AffectedOptions {
        AffectedOptions {
            project_glob_patterns: vec!["**/project.json".to_string()],
            project_deletion_affects_all_projects: deletion_affects_all,
            // Nothing exists under this root, so every matched file reads as deleted.
            workspace_root: "/nx-affected-tests-nonexistent".to_string(),
        }
    }

    /// Asserted sorted: `all_project_names` is what `nx show projects --affected`
    /// prints, and `HashingProjectGraph.nodes` is a `HashMap`.
    #[test]
    fn a_deleted_project_config_affects_every_project() {
        let g = graph(vec![
            ("zebra", project("libs/zebra")),
            ("alpha", project("libs/alpha")),
            ("mike", project("libs/mike")),
        ]);
        assert_eq!(
            projects_from_project_glob_changes(
                &g,
                &files(&["libs/zebra/project.json"]),
                &glob_options(true)
            )
            .unwrap(),
            vec!["alpha", "mike", "zebra"]
        );
    }

    #[test]
    fn the_deletion_fallback_can_be_disabled() {
        let g = graph(vec![
            ("proj1", project("libs/proj1")),
            ("proj2", project("libs/proj2")),
        ]);
        assert!(
            projects_from_project_glob_changes(
                &g,
                &files(&["libs/removed/project.json"]),
                &glob_options(false)
            )
            .unwrap()
            .is_empty()
        );
    }

    /// A path outside the workspace is never probed on the disk, where
    /// `Path::join` would stat it in place of the root.
    #[test]
    fn a_rooted_path_is_never_probed() {
        let g = graph(vec![("proj1", project("libs/proj1"))]);
        for file in ["C:\\etc\\project.json", "/etc/project.json"] {
            assert!(
                projects_from_project_glob_changes(&g, &files(&[file]), &glob_options(true))
                    .unwrap()
                    .is_empty(),
                "{file}"
            );
        }
    }

    /// One plugin's glob failing to parse must not switch deletion detection
    /// off for every other plugin.
    #[test]
    fn an_unparseable_plugin_glob_does_not_disable_the_others() {
        let g = graph(vec![("proj1", project("libs/proj1"))]);
        let options = AffectedOptions {
            project_glob_patterns: vec!["[bad".to_string(), "**/project.json".to_string()],
            ..glob_options(true)
        };
        assert_eq!(
            projects_from_project_glob_changes(
                &g,
                &files(&["libs/removed/project.json"]),
                &options
            )
            .unwrap(),
            vec!["proj1"]
        );
    }

    #[test]
    fn a_changed_file_that_is_not_a_project_config_affects_nothing() {
        let g = graph(vec![("proj1", project("libs/proj1"))]);
        assert!(
            projects_from_project_glob_changes(
                &g,
                &files(&["libs/proj1/src/index.ts"]),
                &glob_options(true)
            )
            .unwrap()
            .is_empty()
        );
    }
}
