//! `mergeCreateNodesResults` in project-graph/utils/project-configuration-utils.ts:
//! merges plugin results into project configurations in precedence order,
//! specified plugins, then synthetic target defaults, then default plugins.

use std::collections::BTreeSet;

use indexmap::IndexMap;

use super::create_nodes::{CreateNodesFailure, CreateNodesResultEntry};
use super::project_nodes::{
    ProjectNodesManager, create_root_map, merge_project_configuration_into_root_map,
};
use super::source_maps::{ConfigurationSourceMaps, SourceInformation, TARGET_DEFAULTS_PLUGIN_NAME};
use super::target_defaults::{
    SharedIdentities, TargetDefaultsError, create_target_defaults_results,
};
use super::target_merging::TargetMergingError;
use super::target_normalization::{
    ExecutorContinuous, ProjectConfigurationError, ValidateAndNormalizeError,
    validate_and_normalize_project_root_map,
};
use crate::native::config::nx_json::NxJsonConfiguration;
use crate::native::config::project::{
    OptionalRootProjectConfiguration, ProjectConfiguration, ProjectMetadata,
};
use crate::native::project_graph::ProjectGraphExternalNode;

/// An error `ProjectConfigurationsError` carries.
#[derive(Debug, Clone)]
pub enum ConfigurationError {
    CreateNodes(CreateNodesFailure),
    /// `MergeNodesError`, with the error it wraps.
    MergeNodes {
        file: String,
        plugin_name: String,
        plugin_index: Option<u32>,
        cause: MergeCause,
    },
    Project(ProjectConfigurationError),
}

/// The error a merge threw, as TS rebuilds it.
#[derive(Debug, Clone)]
pub struct MergeCause {
    /// The JS error class: `Error`, `TypeError` or `IntegerLikeSpreadKeyError`.
    pub name: String,
    pub message: String,
    /// The TS message starts with the terminal-styled `NX_PREFIX`.
    pub nx_prefixed: bool,
}

impl From<&TargetMergingError> for MergeCause {
    fn from(error: &TargetMergingError) -> Self {
        let (name, nx_prefixed) = match error {
            TargetMergingError::IntegerLikeSpreadKey(_) => ("IntegerLikeSpreadKeyError", false),
            TargetMergingError::ExecutorAndCommand(_)
            | TargetMergingError::MisplacedWorkspaceRoot(_) => ("Error", true),
            TargetMergingError::TypeError(_) => ("TypeError", false),
        };
        Self {
            name: name.into(),
            message: error.to_string(),
            nx_prefixed,
        }
    }
}

/// An error TS does not collect, which fails the whole build.
#[derive(Debug, thiserror::Error)]
pub enum MergeFatal {
    #[error(transparent)]
    TargetDefaults(#[from] TargetDefaultsError),
    #[error(transparent)]
    TargetMerging(#[from] TargetMergingError),
}

/// The merge up to name substitution; normalization needs the executor
/// answers this state lets the caller collect.
pub struct MergedNodes {
    manager: ProjectNodesManager,
    pub external_nodes: IndexMap<String, ProjectGraphExternalNode>,
    pub source_maps: ConfigurationSourceMaps,
}

impl MergedNodes {
    /// The merged projects by root, before targets are finished.
    pub fn root_map(&self) -> &IndexMap<String, ProjectConfiguration> {
        self.manager.get_root_map()
    }
}

pub struct ProjectConfigurations {
    /// Project configurations by root.
    pub projects: IndexMap<String, ProjectConfiguration>,
    pub external_nodes: IndexMap<String, ProjectGraphExternalNode>,
    /// Root to project name.
    pub project_root_map: IndexMap<String, String>,
    pub source_maps: ConfigurationSourceMaps,
}

pub fn merge_create_nodes_results(
    specified_results: &[Vec<CreateNodesResultEntry>],
    default_results: &[Vec<CreateNodesResultEntry>],
    nx_json: &NxJsonConfiguration,
    errors: &mut Vec<ConfigurationError>,
) -> Result<MergedNodes, MergeFatal> {
    let mut merged = MergedNodes {
        manager: ProjectNodesManager::new(),
        external_nodes: IndexMap::new(),
        source_maps: ConfigurationSourceMaps::new(),
    };

    let no_shared = SharedIdentities::new();
    for plugin_results in specified_results {
        merge_from_single_plugin(plugin_results, &no_shared, &mut merged, errors);
    }

    let target_defaults = nx_json.target_defaults.as_ref();
    if target_defaults.is_some_and(|defaults| !defaults.is_empty()) {
        // Staging only predicts the default layer's merged shape for
        // synthesis; its errors and external nodes surface in the real merge.
        let mut intermediate = IndexMap::new();
        for plugin_results in default_results {
            for entry in plugin_results {
                let source_info = source_info(entry);
                for (root, node) in entry.result.projects.iter().flatten() {
                    let Ok(node) = node.read() else {
                        continue;
                    };
                    let _ = merge_project_configuration_into_root_map(
                        &mut intermediate,
                        with_root(root, node),
                        None,
                        Some(&source_info),
                        false,
                        true,
                    );
                }
            }
        }

        let synthesized = create_target_defaults_results(
            merged.manager.get_root_map(),
            &intermediate,
            target_defaults,
            Some(&merged.source_maps),
        )?;
        if !synthesized.results.is_empty() {
            let entries: Vec<CreateNodesResultEntry> = synthesized
                .results
                .into_iter()
                .map(|(file, result)| CreateNodesResultEntry {
                    plugin: TARGET_DEFAULTS_PLUGIN_NAME.into(),
                    file,
                    result,
                    plugin_index: None,
                })
                .collect();
            merge_from_single_plugin(&entries, &synthesized.shared, &mut merged, errors);
        }
    }

    for plugin_results in default_results {
        merge_from_single_plugin(plugin_results, &no_shared, &mut merged, errors);
    }

    merged.manager.apply_substitutions();
    Ok(merged)
}

/// The executors normalization will ask about, found by normalizing a copy.
pub fn executors_to_resolve(merged: &MergedNodes, workspace_root: &str) -> BTreeSet<String> {
    let asked = std::cell::RefCell::new(BTreeSet::new());
    let mut copy = merged.manager.get_root_map().clone();
    let _ = validate_and_normalize_project_root_map(
        workspace_root,
        &mut copy,
        &merged.source_maps,
        &|executor| {
            asked.borrow_mut().insert(executor.to_string());
            None
        },
    );
    asked.into_inner()
}

/// What executor lookup reads of the merged projects: each one's name, root
/// and `metadata.js`, which locate local plugins.
pub fn executor_lookup_projects(merged: &MergedNodes) -> IndexMap<String, ProjectConfiguration> {
    merged
        .manager
        .get_root_map()
        .iter()
        .map(|(root, project)| {
            let js = project.metadata.as_ref().and_then(|m| m.js.clone());
            let slice = ProjectConfiguration {
                name: project.name.clone(),
                root: project.root.clone(),
                metadata: js.map(|js| {
                    Box::new(ProjectMetadata {
                        js: Some(js),
                        ..Default::default()
                    })
                }),
                ..Default::default()
            };
            (root.clone(), slice)
        })
        .collect()
}

/// Names, validates and normalizes the merged projects, as the end of
/// `mergeCreateNodesResults` does.
pub fn finish_project_configurations(
    mut merged: MergedNodes,
    workspace_root: &str,
    executor_continuous: ExecutorContinuous<'_>,
    errors: &mut Vec<ConfigurationError>,
) -> Result<ProjectConfigurations, MergeFatal> {
    match validate_and_normalize_project_root_map(
        workspace_root,
        merged.manager.get_root_map_mut(),
        &merged.source_maps,
        executor_continuous,
    ) {
        Ok(()) => {}
        Err(ValidateAndNormalizeError::Aggregate(collected)) => {
            errors.extend(collected.into_iter().map(ConfigurationError::Project));
        }
        Err(ValidateAndNormalizeError::TargetMerging(error)) => return Err(error.into()),
    }

    let projects = merged.manager.into_root_map();
    let project_root_map = create_root_map(&projects);
    Ok(ProjectConfigurations {
        projects,
        external_nodes: merged.external_nodes,
        project_root_map,
        source_maps: merged.source_maps,
    })
}

/// `mergeCreateNodesResultsFromSinglePlugin`: merge every project of the
/// batch first, then register name references against the merged entries.
fn merge_from_single_plugin(
    plugin_results: &[CreateNodesResultEntry],
    shared: &SharedIdentities,
    merged: &mut MergedNodes,
    errors: &mut Vec<ConfigurationError>,
) {
    for entry in plugin_results {
        let source_info = source_info(entry);
        let shared = shared.get(&entry.file);
        for (root, node) in entry.result.projects.iter().flatten() {
            let project = match node.read() {
                Ok(node) => with_root(root, node),
                Err(error) => {
                    errors.push(merge_error(entry, type_error(error.to_string())));
                    continue;
                }
            };
            if let Err(error) = merged.manager.merge_project_node(
                project,
                Some(&mut merged.source_maps),
                Some(&source_info),
                shared.and_then(|roots| roots.get(root)),
            ) {
                errors.push(merge_error(entry, MergeCause::from(&error)));
            }
        }
        for (name, node) in entry.result.external_nodes.iter().flatten() {
            match node.read() {
                Ok(node) => {
                    merged.external_nodes.insert(name.clone(), node);
                }
                Err(error) => errors.push(merge_error(entry, type_error(error.to_string()))),
            }
        }
    }

    for entry in plugin_results {
        if let Err(error) = merged
            .manager
            .register_name_refs(entry.result.projects.as_ref())
        {
            errors.push(merge_error(entry, type_error(error.to_string())));
        }
    }
}

fn type_error(message: String) -> MergeCause {
    MergeCause {
        name: "TypeError".into(),
        message,
        nx_prefixed: false,
    }
}

fn merge_error(entry: &CreateNodesResultEntry, cause: MergeCause) -> ConfigurationError {
    ConfigurationError::MergeNodes {
        file: entry.file.clone(),
        plugin_name: entry.plugin.clone(),
        plugin_index: entry.plugin_index,
        cause,
    }
}

fn source_info(entry: &CreateNodesResultEntry) -> SourceInformation {
    (Some(entry.file.clone()), entry.plugin.clone())
}

/// `{ root, ...projectNodes[root] }`.
fn with_root(root: &str, node: OptionalRootProjectConfiguration) -> ProjectConfiguration {
    let OptionalRootProjectConfiguration {
        name,
        targets,
        root: node_root,
        source_root,
        project_type,
        generators,
        implicit_dependencies,
        named_inputs,
        tags,
        release,
        metadata,
        rest,
    } = node;
    ProjectConfiguration {
        name,
        targets,
        root: node_root.unwrap_or_else(|| root.to_string()),
        source_root,
        project_type,
        generators,
        implicit_dependencies,
        named_inputs,
        tags,
        release,
        metadata,
        rest,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn nx_json(json: &str) -> NxJsonConfiguration {
        serde_json::from_str(json).unwrap()
    }

    fn entry(plugin: &str, file: &str, result: &str) -> CreateNodesResultEntry {
        CreateNodesResultEntry {
            plugin: plugin.into(),
            file: file.into(),
            result: serde_json::from_str(result).unwrap(),
            plugin_index: None,
        }
    }

    fn merge(
        specified: Vec<Vec<CreateNodesResultEntry>>,
        default: Vec<Vec<CreateNodesResultEntry>>,
        nx_json_config: &str,
    ) -> (ProjectConfigurations, Vec<ConfigurationError>) {
        let mut errors = Vec::new();
        let merged =
            merge_create_nodes_results(&specified, &default, &nx_json(nx_json_config), &mut errors)
                .unwrap();
        let configurations =
            finish_project_configurations(merged, "/does-not-exist", &|_| None, &mut errors)
                .unwrap();
        (configurations, errors)
    }

    #[test]
    fn layers_specified_plugins_under_default_plugins_and_records_sources() {
        let (configurations, errors) = merge(
            vec![vec![entry(
                "inferred",
                "libs/a/vite.config.ts",
                r#"{"projects":{"libs/a":{"targets":{"build":{"command":"vite build"}}}},"externalNodes":{"npm:x":{"type":"npm","name":"npm:x","data":{"version":"1","packageName":"x"}}}}"#,
            )]],
            vec![vec![entry(
                "nx/core/project-json",
                "libs/a/project.json",
                r#"{"projects":{"libs/a":{"name":"a","targets":{"test":{"command":"vitest"}}}}}"#,
            )]],
            "{}",
        );

        assert!(errors.is_empty(), "{errors:?}");
        let a = &configurations.projects["libs/a"];
        assert_eq!(a.name.as_deref(), Some("a"));
        let targets: Vec<&String> = a.targets.as_ref().unwrap().keys().collect();
        assert_eq!(targets, ["build", "test"]);
        assert_eq!(configurations.project_root_map["libs/a"], "a");
        assert!(configurations.external_nodes.contains_key("npm:x"));
        let sources = &configurations.source_maps["libs/a"];
        assert_eq!(sources["targets.build"].1, "inferred");
        assert_eq!(sources["targets.test"].1, "nx/core/project-json");
    }

    #[test]
    fn applies_target_defaults_between_the_layers() {
        let (configurations, errors) = merge(
            vec![],
            vec![vec![entry(
                "nx/core/project-json",
                "libs/a/project.json",
                r#"{"projects":{"libs/a":{"name":"a","targets":{"build":{"executor":"nx:noop"}}}}}"#,
            )]],
            r#"{"targetDefaults":{"build":{"cache":true,"dependsOn":["^build"]}}}"#,
        );

        assert!(errors.is_empty(), "{errors:?}");
        let build = &configurations.projects["libs/a"].targets.as_ref().unwrap()["build"];
        assert_eq!(build.cache, Some(true));
        assert_eq!(build.executor.as_deref(), Some("nx:noop"));
    }

    #[test]
    fn collects_a_merge_error_with_its_plugin_and_keeps_merging() {
        let (configurations, errors) = merge(
            vec![vec![entry(
                "bad",
                "libs/a/x.json",
                r#"{"projects":{"libs/a":{"name":"a","targets":{"build":{"executor":"nx:noop","command":"echo"}}}}}"#,
            )]],
            vec![vec![entry(
                "nx/core/project-json",
                "libs/b/project.json",
                r#"{"projects":{"libs/b":{"name":"b"}}}"#,
            )]],
            "{}",
        );

        assert!(configurations.projects.contains_key("libs/b"));
        // The failed merge leaves a nameless `{ root }` entry, as in TS.
        let [
            ConfigurationError::MergeNodes {
                file,
                plugin_name,
                cause,
                ..
            },
            ConfigurationError::Project(ProjectConfigurationError::ProjectsWithNoName(_)),
        ] = errors.as_slice()
        else {
            panic!("expected a merge error, then the nameless root, got {errors:?}");
        };
        assert_eq!(
            (file.as_str(), plugin_name.as_str()),
            ("libs/a/x.json", "bad")
        );
        assert!(cause.nx_prefixed);
        assert_eq!(
            cause.message,
            "Project at libs/a should not have executor and command both configured."
        );
    }

    #[test]
    fn keeps_the_project_and_targets_around_an_off_type_value() {
        let (configurations, errors) = merge(
            vec![],
            vec![vec![entry(
                "nx/core/project-json",
                "libs/a/project.json",
                r#"{"projects":{"libs/a":{"name":"a","projectType":"lib","targets":{"build":{"command":"x","outputs":"dist"},"serve":{"command":"y","continuous":true}}}}}"#,
            )]],
            r#"{"targetDefaults":{"build":{"cache":"true"},"serve":{"readyWhen":{"...":true,"timeout":5}}}}"#,
        );

        assert!(errors.is_empty(), "{errors:?}");
        let a = serde_json::to_value(&configurations.projects["libs/a"]).unwrap();
        assert_eq!(a["projectType"], "lib");
        assert_eq!(a["targets"]["build"]["cache"], "true");
        assert_eq!(a["targets"]["build"]["outputs"], "dist");
        assert_eq!(
            a["targets"]["serve"]["readyWhen"],
            serde_json::json!({ "timeout": 5 })
        );
    }

    #[test]
    fn a_later_layer_replaces_an_off_type_project_value() {
        for (lower, upper) in [(r#""lib""#, r#""library""#), (r#""library""#, r#""lib""#)] {
            let layer = |plugin: &str, project_type: &str| {
                vec![entry(
                    plugin,
                    "libs/a/x.json",
                    &format!(
                        r#"{{"projects":{{"libs/a":{{"name":"a","projectType":{project_type}}}}}}}"#
                    ),
                )]
            };
            let (configurations, _) =
                merge(vec![layer("one", lower)], vec![layer("two", upper)], "{}");
            let a = serde_json::to_string(&configurations.projects["libs/a"]).unwrap();
            assert_eq!(a.matches("projectType").count(), 1, "{a}");
            assert!(a.contains(&format!(r#""projectType":{upper}"#)), "{a}");
        }
    }

    #[test]
    fn reports_projects_without_a_name() {
        let (_, errors) = merge(
            vec![],
            vec![vec![entry(
                "nx/core/project-json",
                "libs/a/x.json",
                r#"{"projects":{"libs/a":{}}}"#,
            )]],
            "{}",
        );
        assert!(
            matches!(
                errors.as_slice(),
                [ConfigurationError::Project(
                    ProjectConfigurationError::ProjectsWithNoName(_)
                )]
            ),
            "{errors:?}"
        );
    }

    #[test]
    fn finds_the_executors_normalization_asks_about() {
        let mut errors = Vec::new();
        let merged = merge_create_nodes_results(
            &[],
            &[vec![entry(
                "nx/core/project-json",
                "libs/a/project.json",
                r#"{"projects":{"libs/a":{"name":"a","targets":{"serve":{"executor":"@nx/web:serve"},"build":{"executor":"@nx/js:tsc","continuous":false}}}}}"#,
            )]],
            &nx_json("{}"),
            &mut errors,
        )
        .unwrap();
        let asked: Vec<String> = executors_to_resolve(&merged, "/w").into_iter().collect();
        assert_eq!(asked, ["@nx/web:serve"]);
    }

    #[test]
    fn hands_executor_lookup_only_what_locates_local_plugins() {
        let mut errors = Vec::new();
        let merged = merge_create_nodes_results(
            &[vec![entry(
                "inferred",
                "tools/plugin/package.json",
                r#"{"projects":{"tools/plugin":{"name":"plugin","tags":["t"],"targets":{"build":{"command":"x"}},"metadata":{"technologies":["js"],"js":{"packageName":"@org/plugin","packageMain":"index.js"}}}}}"#,
            )]],
            &[vec![entry(
                "nx/core/project-json",
                "libs/a/project.json",
                r#"{"projects":{"libs/a":{"name":"a"}}}"#,
            )]],
            &nx_json("{}"),
            &mut errors,
        )
        .unwrap();

        let projects = serde_json::to_value(executor_lookup_projects(&merged)).unwrap();

        assert_eq!(
            projects,
            serde_json::json!({
                "tools/plugin": {
                    "name": "plugin",
                    "root": "tools/plugin",
                    "metadata": { "js": { "packageName": "@org/plugin", "packageMain": "index.js" } }
                },
                "libs/a": { "name": "a", "root": "libs/a" }
            })
        );
    }
}
