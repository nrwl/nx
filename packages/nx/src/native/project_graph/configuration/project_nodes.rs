//! project-graph/utils/project-configuration/project-nodes-manager.ts.

use std::collections::HashSet;

use indexmap::map::Entry;
use indexmap::{IndexMap, IndexSet};

use super::name_substitution::{NameSubstitutionError, ProjectNameInNodePropsManager};
use super::source_maps::{
    ConfigurationSourceMaps, SourceInformation, SourceMap, record_target_identity_source_map_info,
    target_source_map_key,
};
use super::target_merging::{
    TargetMergingError, merge_metadata, merge_target_layer, resolve_command_syntactic_sugar,
};
use super::target_normalization::{
    MultipleProjectsWithSameNameError, ProjectConfigurationError, ProjectsWithNoNameError,
    ValidateProjectError, analyze_worktree_conflicts,
};
use nx_project_graph::config::project::{OptionalRootProjectConfiguration, ProjectConfiguration};
use nx_project_graph::value::is_truthy;
use nx_project_graph::value::{Object, Value, js_insert, spread_entries};

pub use super::target_normalization::validate_project;

type Result<T> = std::result::Result<T, TargetMergingError>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MergeProjectOutcome {
    pub name_changed: bool,
}

/// Writes `info` at `key` when both the source map and the source are given.
fn record(source_map: &mut Option<&mut SourceMap>, info: Option<&SourceInformation>, key: &str) {
    if let (Some(source_map), Some(info)) = (source_map.as_deref_mut(), info) {
        source_map.insert(key.to_string(), info.clone());
    }
}

/// `sourceMap[key] ??= info`.
fn record_if_absent(
    source_map: &mut Option<&mut SourceMap>,
    info: Option<&SourceInformation>,
    key: &str,
) {
    if let (Some(source_map), Some(info)) = (source_map.as_deref_mut(), info) {
        source_map
            .entry(key.to_string())
            .or_insert_with(|| info.clone());
    }
}

/// Merges `project` into `project_root_map` at its root, an empty root
/// standing for `'.'`.
///
/// On an error the root map keeps what the TS leaves behind: a new entry for
/// the root, and the base metadata and targets already merged in place.
pub fn merge_project_configuration_into_root_map(
    project_root_map: &mut IndexMap<String, ProjectConfiguration>,
    project: ProjectConfiguration,
    configuration_source_maps: Option<&mut ConfigurationSourceMaps>,
    source_information: Option<&SourceInformation>,
    skip_target_normalization: bool,
    defer_spreads_without_base: bool,
) -> Result<MergeProjectOutcome> {
    merge_project_layer(
        project_root_map,
        project,
        configuration_source_maps,
        source_information,
        skip_target_normalization,
        defer_spreads_without_base,
        None,
    )
}

/// [`merge_project_configuration_into_root_map`], where `sharing_identity`
/// names the targets that share their identity with their base.
fn merge_project_layer(
    project_root_map: &mut IndexMap<String, ProjectConfiguration>,
    mut project: ProjectConfiguration,
    configuration_source_maps: Option<&mut ConfigurationSourceMaps>,
    source_information: Option<&SourceInformation>,
    skip_target_normalization: bool,
    defer_spreads_without_base: bool,
    sharing_identity: Option<&HashSet<String>>,
) -> Result<MergeProjectOutcome> {
    if project.root.is_empty() {
        project.root = ".".into();
    }
    let root = project.root.clone();

    let mut source_map: Option<&mut SourceMap> =
        configuration_source_maps.map(|maps| maps.entry(root.clone()).or_default());
    let info = source_information.filter(|_| source_map.is_some());

    let matching = match project_root_map.entry(root.clone()) {
        Entry::Occupied(entry) => entry.into_mut(),
        Entry::Vacant(entry) => {
            record(&mut source_map, info, "root");
            entry.insert(ProjectConfiguration {
                root: root.clone(),
                ..Default::default()
            })
        }
    };
    let previous_name = matching.name.clone();

    // Replaced properties, recorded in the order TS reads them; assigned only
    // once every fallible merge below has succeeded.
    record(&mut source_map, info, "root");
    if project.name.is_some() {
        record(&mut source_map, info, "name");
    }
    if project.source_root.is_some() {
        record(&mut source_map, info, "sourceRoot");
    }
    if project.project_type.is_some() {
        record(&mut source_map, info, "projectType");
    }
    if project.release.is_some() {
        record(&mut source_map, info, "release");
    }
    for key in project.rest.keys() {
        record(&mut source_map, info, key);
    }

    let tags = project.tags.take().map(|tags| {
        record_if_absent(&mut source_map, info, "tags");
        for tag in &tags {
            record(&mut source_map, info, &format!("tags.{tag}"));
        }
        let unique: IndexSet<String> = matching
            .tags
            .iter()
            .flatten()
            .cloned()
            .chain(tags)
            .collect();
        unique.into_iter().collect::<Vec<_>>()
    });

    let implicit_dependencies = project.implicit_dependencies.take().map(|added| {
        record_if_absent(&mut source_map, info, "implicitDependencies");
        for dependency in &added {
            record(
                &mut source_map,
                info,
                &format!("implicitDependencies.{dependency}"),
            );
        }
        let mut concatenated = matching.implicit_dependencies.clone().unwrap_or_default();
        concatenated.extend(added);
        concatenated
    });

    let generators = project.generators.take().map(|generators| {
        record_if_absent(&mut source_map, info, "generators");
        for (generator, options) in &generators {
            record(&mut source_map, info, &format!("generators.{generator}"));
            for (property, _) in spread_entries(options) {
                record(
                    &mut source_map,
                    info,
                    &format!("generators.{generator}.{property}"),
                );
            }
        }
        let mut merged = generators.clone();
        for (generator, existing) in matching.generators.iter().flatten() {
            let mut options = Object::new();
            let overrides = generators.get(generator).map(spread_entries);
            for (key, value) in spread_entries(existing)
                .into_iter()
                .chain(overrides.into_iter().flatten())
            {
                js_insert(&mut options, key, value);
            }
            merged.insert(generator.clone(), Value::Object(options));
        }
        merged
    });

    let named_inputs = project.named_inputs.take().map(|named_inputs| {
        record_if_absent(&mut source_map, info, "namedInputs");
        for named_input in named_inputs.keys() {
            record(&mut source_map, info, &format!("namedInputs.{named_input}"));
        }
        let mut merged = matching.named_inputs.clone().unwrap_or_default();
        merged.extend(named_inputs);
        merged
    });

    let metadata = match project.metadata.take() {
        Some(metadata) => Some(merge_metadata(
            source_map.as_deref_mut(),
            source_information,
            "metadata",
            metadata.as_ref(),
            matching.metadata.as_deref_mut(),
        )?),
        None => None,
    };

    // TS assigns the base's targets object itself, so merges land in the base
    // and later targets read earlier results as their base. With no base
    // targets, every target merges onto nothing.
    let mut fresh_targets = None;
    if let Some(project_targets) = project.targets.take() {
        record_if_absent(&mut source_map, info, "targets");
        let shared = matching.targets.is_some();
        let targets = match matching.targets.as_mut() {
            Some(targets) => targets,
            None => fresh_targets.insert(IndexMap::new()),
        };

        for (target_name, target) in project_targets {
            let shares_identity = sharing_identity.is_some_and(|t| t.contains(&target_name));
            if let (Some(source_map), Some(info)) = (source_map.as_deref_mut(), info) {
                record_target_identity_source_map_info(
                    source_map,
                    &target_source_map_key(&target_name),
                    info,
                    false,
                );
            }

            let normalized = if skip_target_normalization {
                target
            } else {
                resolve_command_syntactic_sugar(target, &root)?
            };

            let mut matching_targets = if is_glob_pattern(&target_name) {
                let target_names: Vec<String> = targets.keys().cloned().collect();
                find_matching_target_names(&target_name, &target_names)
            } else {
                Vec::new()
            };
            if matching_targets.is_empty() {
                matching_targets = vec![target_name];
            }

            for matching_target_name in matching_targets {
                let base = targets.get_mut(&matching_target_name).filter(|_| shared);
                let merged = merge_target_layer(
                    &normalized,
                    base,
                    source_map.as_deref_mut(),
                    source_information,
                    Some(&format!("targets.{matching_target_name}")),
                    defer_spreads_without_base,
                    shares_identity,
                )?;
                targets.insert(matching_target_name, merged);
            }
        }
    }

    if let Some(name) = project.name {
        matching.name = Some(name);
    }
    if let Some(source_root) = project.source_root {
        matching.source_root = Some(source_root);
        matching.rest.shift_remove("sourceRoot");
    }
    if let Some(project_type) = project.project_type {
        matching.project_type = Some(project_type);
        matching.rest.shift_remove("projectType");
    }
    if let Some(release) = project.release {
        matching.release = Some(release);
        matching.rest.shift_remove("release");
    }
    for (key, value) in project.rest {
        // An off-type value replaces a typed one too.
        match key.as_str() {
            "sourceRoot" => matching.source_root = None,
            "projectType" => matching.project_type = None,
            "release" => matching.release = None,
            _ => {}
        }
        js_insert(&mut matching.rest, key, value);
    }
    if tags.is_some() {
        matching.tags = tags;
    }
    if implicit_dependencies.is_some() {
        matching.implicit_dependencies = implicit_dependencies;
    }
    if generators.is_some() {
        matching.generators = generators;
    }
    if named_inputs.is_some() {
        matching.named_inputs = named_inputs;
    }
    if let Some(metadata) = metadata {
        matching.metadata = Some(Box::new(metadata));
    }
    if fresh_targets.is_some() {
        matching.targets = fresh_targets;
    }

    let name_changed = matching
        .name
        .as_deref()
        .is_some_and(|name| !name.is_empty())
        && matching.name != previous_name;
    Ok(MergeProjectOutcome { name_changed })
}

/// The existing target names a glob-pattern target key merges onto, the same
/// way target defaults match atomized targets. Empty for a non-glob key or a
/// pattern matching nothing; the merge treats those as literal target names.
pub fn find_matching_target_names(pattern: &str, target_names: &[String]) -> Vec<String> {
    if !is_glob_pattern(pattern) {
        return Vec::new();
    }
    target_names
        .iter()
        .filter(|name| minimatch(name, pattern))
        .cloned()
        .collect()
}

/// `isGlobPattern` in utils/globs.ts.
fn is_glob_pattern(pattern: &str) -> bool {
    pattern
        .chars()
        .any(|c| matches!(c, '*' | '|' | '{' | '}' | '(' | ')' | '['))
}

/// `minimatch(name, pattern)`. A leading `#` makes a minimatch comment, which
/// matches nothing. Unlike minimatch, a wildcard matches a leading `.`.
fn minimatch(name: &str, pattern: &str) -> bool {
    !pattern.starts_with('#')
        && crate::glob::build_glob_set(&[pattern]).is_ok_and(|glob| glob.is_match(name))
}

/// Validates every project and keys them by name. Strips a truthy
/// `// targets` and fills a missing name from package.json in place.
pub fn read_project_configurations_from_root_map(
    project_root_map: &mut IndexMap<String, ProjectConfiguration>,
    workspace_root: &str,
) -> std::result::Result<IndexMap<String, ProjectConfiguration>, Box<ProjectConfigurationError>> {
    let mut projects: IndexMap<String, ProjectConfiguration> = IndexMap::new();
    let mut roots_by_name: IndexMap<String, String> = IndexMap::new();
    let mut conflicts: IndexMap<String, Vec<String>> = IndexMap::new();
    let mut project_roots_with_no_name: Vec<String> = Vec::new();

    for project in project_root_map.values_mut() {
        if project.rest.get("// targets").is_some_and(is_truthy) {
            project.rest.shift_remove("// targets");
        }

        match validate_project(project, &roots_by_name, workspace_root) {
            Ok(()) => {
                let name = project.name.clone().unwrap_or_default();
                roots_by_name.insert(name.clone(), project.root.clone());
                projects.insert(name, project.clone());
            }
            Err(ValidateProjectError::NoName(e)) => project_roots_with_no_name.push(e.project_root),
            Err(ValidateProjectError::ExistingName(e)) => {
                let first_root = roots_by_name
                    .get(&e.project_name)
                    .cloned()
                    .unwrap_or_else(|| "undefined".into());
                conflicts
                    .entry(e.project_name)
                    .or_insert_with(|| vec![first_root])
                    .push(e.project_root);
            }
        }
    }

    if !conflicts.is_empty() {
        let worktree_advice = analyze_worktree_conflicts(workspace_root, &conflicts);
        return Err(Box::new(
            MultipleProjectsWithSameNameError {
                conflicts,
                projects: roots_by_name,
                worktree_advice,
            }
            .into(),
        ));
    }
    if !project_roots_with_no_name.is_empty() {
        return Err(Box::new(
            ProjectsWithNoNameError {
                project_roots: project_roots_with_no_name,
                projects: roots_by_name,
            }
            .into(),
        ));
    }
    Ok(projects)
}

/// Root to project name, for every project with a name.
pub fn create_root_map(
    project_root_map: &IndexMap<String, ProjectConfiguration>,
) -> IndexMap<String, String> {
    project_root_map
        .iter()
        .filter_map(|(root, project)| Some((root.clone(), project.name.clone()?)))
        .collect()
}

/// Owns the root map (root to project configuration) and the name map
/// (current name to root), and coordinates merges with the
/// [`ProjectNameInNodePropsManager`] for deferred name substitutions.
#[derive(Debug, Default)]
pub struct ProjectNodesManager {
    root_map: IndexMap<String, ProjectConfiguration>,
    name_map: IndexMap<String, String>,
    name_substitution_manager: ProjectNameInNodePropsManager,
}

impl ProjectNodesManager {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn get_root_map(&self) -> &IndexMap<String, ProjectConfiguration> {
        &self.root_map
    }

    pub fn get_root_map_mut(&mut self) -> &mut IndexMap<String, ProjectConfiguration> {
        &mut self.root_map
    }

    pub fn into_root_map(self) -> IndexMap<String, ProjectConfiguration> {
        self.root_map
    }

    /// Merges a project into the root map as a final merge, so dangling
    /// `'...'` spreads resolve, then updates the name map and tells the
    /// substitution manager when the name at this root changed.
    pub fn merge_project_node(
        &mut self,
        project: ProjectConfiguration,
        configuration_source_maps: Option<&mut ConfigurationSourceMaps>,
        source_information: Option<&SourceInformation>,
        sharing_identity: Option<&HashSet<String>>,
    ) -> Result<()> {
        // Read before the merge normalizes an empty root, as TS does.
        let previous_name = self
            .root_map
            .get(&project.root)
            .and_then(|existing| existing.name.clone());
        let root = if project.root.is_empty() {
            ".".to_string()
        } else {
            project.root.clone()
        };

        merge_project_layer(
            &mut self.root_map,
            project,
            configuration_source_maps,
            source_information,
            false,
            false,
            sharing_identity,
        )?;

        let Some(current_name) = self
            .root_map
            .get(&root)
            .and_then(|merged| merged.name.clone())
            .filter(|name| !name.is_empty())
        else {
            return Ok(());
        };

        if let Some(previous) = previous_name.as_deref().filter(|p| !p.is_empty())
            && previous != current_name
        {
            self.name_map.shift_remove(previous);
        }
        let renamed = previous_name.as_deref() != Some(current_name.as_str());
        self.name_map.insert(current_name.clone(), root.clone());
        if renamed {
            self.name_substitution_manager
                .identify_project_with_root(&root, &current_name);
        }
        Ok(())
    }

    /// Marks name references in `inputs` and `dependsOn` of the merged root
    /// map entries for the roots a plugin result names. The merged entries,
    /// not the plugin results, take the markers, so later merges that re-read
    /// the results see them unchanged.
    pub fn register_name_refs<V>(
        &mut self,
        plugin_result_projects: Option<&IndexMap<String, V>>,
    ) -> std::result::Result<(), NameSubstitutionError> {
        let Some(plugin_result_projects) = plugin_result_projects else {
            return Ok(());
        };
        let scoped: Vec<&String> = plugin_result_projects
            .keys()
            .filter(|root| self.root_map.contains_key(*root))
            .collect();
        self.name_substitution_manager.register_name_refs(
            scoped,
            &mut self.root_map,
            &self.name_map,
        )
    }

    /// Applies every pending name substitution. Call once after all plugin
    /// results have been merged.
    pub fn apply_substitutions(&mut self) {
        self.name_substitution_manager
            .apply_substitutions(&mut self.root_map, &self.name_map);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use nx_ipc::value::DaemonValue as Value;

    fn value(json: &str) -> Value {
        serde_json::from_str(json).unwrap()
    }

    fn project(json: &str) -> ProjectConfiguration {
        serde_json::from_str(json).unwrap()
    }

    /// The serialized JSON shape of `typed`.
    fn json(typed: &impl serde::Serialize) -> Value {
        serde_json::from_str(&serde_json::to_string(typed).unwrap()).unwrap()
    }

    fn info(file: &str, plugin: &str) -> SourceInformation {
        (Some(file.into()), plugin.into())
    }

    fn at(project: &ProjectConfiguration, path: &[&str]) -> Value {
        path.iter()
            .fold(&json(project), |value, key| {
                value.get(key).expect("path exists")
            })
            .clone()
    }

    /// `RootMapBuilder` in the spec: each project keyed by its root.
    fn root_map(projects: &[&str]) -> IndexMap<String, ProjectConfiguration> {
        projects
            .iter()
            .map(|json| {
                let project = project(json);
                (project.root.clone(), project)
            })
            .collect()
    }

    fn merge(map: &mut IndexMap<String, ProjectConfiguration>, json: &str) {
        merge_project_configuration_into_root_map(map, project(json), None, None, false, true)
            .unwrap();
    }

    fn merge_with_source_map(
        map: &mut IndexMap<String, ProjectConfiguration>,
        json: &str,
        source_maps: &mut ConfigurationSourceMaps,
        source_info: SourceInformation,
    ) {
        merge_project_configuration_into_root_map(
            map,
            project(json),
            Some(source_maps),
            Some(&source_info),
            false,
            true,
        )
        .unwrap();
    }

    fn source_maps_for(root: &str, entries: &[(&str, (&str, &str))]) -> ConfigurationSourceMaps {
        let mut source_map = SourceMap::new();
        for (key, (file, plugin)) in entries {
            source_map.insert(key.to_string(), info(file, plugin));
        }
        IndexMap::from([(root.to_string(), source_map)])
    }

    /// `assertCorrectKeysInSourceMap`: each key's file is the expected one.
    fn assert_files(source_maps: &ConfigurationSourceMaps, root: &str, expected: &[(&str, &str)]) {
        let source_map = &source_maps[root];
        for (key, file) in expected {
            let entry = source_map
                .get(*key)
                .unwrap_or_else(|| panic!("Expected sourceMap to contain key {key}"));
            assert_eq!(
                entry.0.as_deref(),
                Some(*file),
                "Assertion failed for key '{key}'"
            );
        }
    }

    /// `toMatchObject` over a source map: every expected entry is present.
    fn assert_contains(source_map: &SourceMap, expected: &[(&str, (&str, &str))]) {
        for (key, (file, plugin)) in expected {
            assert_eq!(source_map.get(*key), Some(&info(file, plugin)), "key {key}");
        }
    }

    #[test]
    fn merges_targets_from_different_configurations() {
        let mut map = root_map(&[
            r#"{"root":"libs/lib-a","name":"lib-a","targets":{"echo":{"command":"echo lib-a"}}}"#,
        ]);
        merge(
            &mut map,
            r#"{"root":"libs/lib-a","name":"lib-a","targets":{"build":{"command":"tsc"}}}"#,
        );
        assert_eq!(
            json(&map["libs/lib-a"]),
            value(
                r#"{"root":"libs/lib-a","name":"lib-a","targets":{
                    "echo":{"command":"echo lib-a"},
                    "build":{"executor":"nx:run-commands","options":{"command":"tsc"}}}}"#
            )
        );
    }

    #[test]
    fn merges_target_configurations_of_compatible_target_declarations() {
        let existing = r#"{"command":"already present"}"#;
        let should_merge_a = r#"{"executor":"build","options":{"a":1,"b":{"c":2}},
            "configurations":{"dev":{"foo":"bar"},"prod":{"optimize":true}}}"#;
        let should_merge_b = r#"{"executor":"build","options":{"d":3,"b":{"c":2}},
            "configurations":{"prod":{"foo":"baz"}}}"#;
        let shouldnt_merge_a = r#"{"executor":"build","options":{"a":1}}"#;
        let shouldnt_merge_b = r#"{"executor":"test","options":{"test":1}}"#;
        let new_target = r#"{"executor":"echo","options":{"echo":"echo"}}"#;

        let mut map = root_map(&[&format!(
            r#"{{"root":"libs/lib-a","name":"lib-a","targets":{{
                "existingTarget":{existing},"shouldMerge":{should_merge_a},
                "shouldntMerge":{shouldnt_merge_a}}}}}"#
        )]);
        merge(
            &mut map,
            &format!(
                r#"{{"root":"libs/lib-a","name":"lib-a","targets":{{
                    "shouldMerge":{should_merge_b},"shouldntMerge":{shouldnt_merge_b},
                    "newTarget":{new_target}}}}}"#
            ),
        );
        let targets = at(&map["libs/lib-a"], &["targets"]);
        assert_eq!(targets.get("existingTarget"), Some(&value(existing)));
        assert_eq!(
            targets.get("shouldMerge"),
            Some(&value(
                r#"{"executor":"build","options":{"a":1,"b":{"c":2},"d":3},
                    "configurations":{"dev":{"foo":"bar"},"prod":{"optimize":true,"foo":"baz"}}}"#
            ))
        );
        assert_eq!(targets.get("shouldntMerge"), Some(&value(shouldnt_merge_b)));
        assert_eq!(targets.get("newTarget"), Some(&value(new_target)));
    }

    #[test]
    fn merges_target_configurations_with_glob_pattern_matching() {
        let partial = r#"{"executor":"build","dependsOn":["^build"]}"#;
        let mut map = root_map(&[&format!(
            r#"{{"root":"libs/lib-a","name":"lib-a","targets":{{
                "existingTarget":{{"command":"already present"}},
                "partial-path/a":{partial},"partial-path/b":{partial},"partial-path/c":{partial}}}}}"#
        )]);
        merge(
            &mut map,
            r#"{"root":"libs/lib-a","name":"lib-a","targets":{
                "partial-**/*":{"dependsOn":["^build",{"project":"app","target":"build"}]},
                "ci-*":{"dependsOn":["^production","build"]}}}"#,
        );
        let targets = at(&map["libs/lib-a"], &["targets"]);
        for name in ["partial-path/a", "partial-path/b", "partial-path/c"] {
            assert_eq!(
                targets.get(name),
                Some(&value(
                    r#"{"executor":"build","dependsOn":["^build",{"project":"app","target":"build"}]}"#
                )),
                "{name}"
            );
        }
        assert_eq!(
            targets.get("ci-*"),
            Some(&value(r#"{"dependsOn":["^production","build"]}"#))
        );
        assert_eq!(targets.get("partial-**/*"), None);
    }

    #[test]
    fn concatenates_tags_and_implicit_dependencies() {
        let mut map = root_map(&[
            r#"{"root":"libs/lib-a","name":"lib-a","tags":["a","b"],"implicitDependencies":["lib-b"]}"#,
        ]);
        merge(
            &mut map,
            r#"{"root":"libs/lib-a","name":"lib-a","tags":["b","c"],"implicitDependencies":["lib-c","!lib-b"]}"#,
        );
        assert_eq!(at(&map["libs/lib-a"], &["tags"]), value(r#"["a","b","c"]"#));
        assert_eq!(
            at(&map["libs/lib-a"], &["implicitDependencies"]),
            value(r#"["lib-b","lib-c","!lib-b"]"#)
        );
    }

    #[test]
    fn merges_generator_options() {
        let mut map = root_map(&[
            r#"{"root":"libs/lib-a","name":"lib-a","generators":{"@nx/angular:component":{"style":"scss"}}}"#,
        ]);
        merge(
            &mut map,
            r#"{"root":"libs/lib-a","name":"lib-a","generators":{
                "@nx/angular:component":{"flat":true},"@nx/angular:service":{"spec":false}}}"#,
        );
        assert_eq!(
            at(&map["libs/lib-a"], &["generators"]),
            value(
                r#"{"@nx/angular:component":{"style":"scss","flat":true},
                    "@nx/angular:service":{"spec":false}}"#
            )
        );
    }

    #[test]
    fn merges_generator_defaults_that_are_not_objects_as_js_spreads_them() {
        let mut map = root_map(&[r#"{"root":"libs/lib-a","name":"lib-a","generators":{
                "dir":"libs","tier":1,"envs":["dev"],"keep":"x"}}"#]);
        merge(
            &mut map,
            r#"{"root":"libs/lib-a","name":"lib-a","generators":{
                "dir":{"flat":true},"tier":2,"envs":"ab"}}"#,
        );
        assert_eq!(
            at(&map["libs/lib-a"], &["generators"]),
            value(
                r#"{"dir":{"0":"l","1":"i","2":"b","3":"s","flat":true},"tier":{},
                    "envs":{"0":"a","1":"b"},"keep":{"0":"x"}}"#
            )
        );
    }

    #[test]
    fn merges_named_inputs() {
        let mut map = root_map(&[r#"{"root":"libs/lib-a","name":"lib-a","namedInputs":{
            "production":["{projectRoot}/**/*.ts","!{projectRoot}/**/*.spec.ts"],
            "test":["{projectRoot}/**/*.spec.ts"]}}"#]);
        merge(
            &mut map,
            r#"{"root":"libs/lib-a","name":"lib-a","namedInputs":{
                "another":["{projectRoot}/**/*.ts"],"production":["{projectRoot}/**/*.prod.ts"]}}"#,
        );
        assert_eq!(
            at(&map["libs/lib-a"], &["namedInputs"]),
            value(
                r#"{"production":["{projectRoot}/**/*.prod.ts"],
                    "test":["{projectRoot}/**/*.spec.ts"],
                    "another":["{projectRoot}/**/*.ts"]}"#
            )
        );
    }

    #[test]
    fn merges_release() {
        let mut map = root_map(&[r#"{"root":"libs/lib-a","name":"lib-a"}"#]);
        merge(
            &mut map,
            r#"{"root":"libs/lib-a","name":"lib-a","release":{"version":{"versionActionsOptions":{"fo":"bar"}}}}"#,
        );
        assert_eq!(
            at(&map["libs/lib-a"], &["release"]),
            value(r#"{"version":{"versionActionsOptions":{"fo":"bar"}}}"#)
        );
    }

    #[test]
    fn metadata_is_set_if_not_previously_defined() {
        let mut map = root_map(&[r#"{"root":"libs/lib-a","name":"lib-a"}"#]);
        let mut source_maps = source_maps_for("libs/lib-a", &[]);
        merge_with_source_map(
            &mut map,
            r#"{"root":"libs/lib-a","name":"lib-a","metadata":{
                "technologies":["technology"],"targetGroups":{"group1":["target1","target2"]}}}"#,
            &mut source_maps,
            info("dummy", "dummy.ts"),
        );
        assert_eq!(
            at(&map["libs/lib-a"], &["metadata"]),
            value(
                r#"{"technologies":["technology"],"targetGroups":{"group1":["target1","target2"]}}"#
            )
        );
        assert_contains(
            &source_maps["libs/lib-a"],
            &[
                ("metadata.technologies", ("dummy", "dummy.ts")),
                ("metadata.targetGroups", ("dummy", "dummy.ts")),
                ("metadata.targetGroups.group1", ("dummy", "dummy.ts")),
            ],
        );
    }

    #[test]
    fn metadata_concats_arrays() {
        let mut map = root_map(&[
            r#"{"root":"libs/lib-a","name":"lib-a","metadata":{"technologies":["technology1"]}}"#,
        ]);
        let mut source_maps = source_maps_for(
            "libs/lib-a",
            &[
                ("metadata.technologies", ("existing", "existing.ts")),
                ("metadata.technologies.0", ("existing", "existing.ts")),
            ],
        );
        merge_with_source_map(
            &mut map,
            r#"{"root":"libs/lib-a","name":"lib-a","metadata":{"technologies":["technology2"]}}"#,
            &mut source_maps,
            info("dummy", "dummy.ts"),
        );
        assert_eq!(
            at(&map["libs/lib-a"], &["metadata"]),
            value(r#"{"technologies":["technology1","technology2"]}"#)
        );
        assert_contains(
            &source_maps["libs/lib-a"],
            &[
                ("metadata.technologies", ("existing", "existing.ts")),
                ("metadata.technologies.0", ("existing", "existing.ts")),
                ("metadata.technologies.1", ("dummy", "dummy.ts")),
            ],
        );
    }

    #[test]
    fn metadata_concats_second_level_arrays() {
        let mut map = root_map(&[
            r#"{"root":"libs/lib-a","name":"lib-a","metadata":{"targetGroups":{"group1":["target1"]}}}"#,
        ]);
        let mut source_maps = source_maps_for(
            "libs/lib-a",
            &[
                ("metadata.targetGroups", ("existing", "existing.ts")),
                ("metadata.targetGroups.group1", ("existing", "existing.ts")),
                (
                    "metadata.targetGroups.group1.0",
                    ("existing", "existing.ts"),
                ),
            ],
        );
        merge_with_source_map(
            &mut map,
            r#"{"root":"libs/lib-a","name":"lib-a","metadata":{"targetGroups":{"group1":["target2"]}}}"#,
            &mut source_maps,
            info("dummy", "dummy.ts"),
        );
        assert_eq!(
            at(&map["libs/lib-a"], &["metadata"]),
            value(r#"{"targetGroups":{"group1":["target1","target2"]}}"#)
        );
        assert_contains(
            &source_maps["libs/lib-a"],
            &[
                ("metadata.targetGroups", ("existing", "existing.ts")),
                ("metadata.targetGroups.group1", ("existing", "existing.ts")),
                (
                    "metadata.targetGroups.group1.0",
                    ("existing", "existing.ts"),
                ),
                ("metadata.targetGroups.group1.1", ("dummy", "dummy.ts")),
            ],
        );
    }

    #[test]
    fn metadata_does_not_clobber_target_groups() {
        let mut map = root_map(&[
            r#"{"root":"libs/lib-a","name":"lib-a","metadata":{"targetGroups":{"group2":["target3"]}}}"#,
        ]);
        let mut source_maps = source_maps_for("libs/lib-a", &[]);
        merge_with_source_map(
            &mut map,
            r#"{"root":"libs/lib-a","name":"lib-a","metadata":{
                "technologies":["technology"],"targetGroups":{"group1":["target1","target2"]}}}"#,
            &mut source_maps,
            info("dummy", "dummy.ts"),
        );
        assert_eq!(
            at(&map["libs/lib-a"], &["metadata"]),
            value(
                r#"{"targetGroups":{"group2":["target3"],"group1":["target1","target2"]},
                    "technologies":["technology"]}"#
            )
        );
    }

    #[test]
    fn metadata_is_added_to_targets() {
        let mut map = root_map(&[r#"{"root":"libs/lib-a","name":"lib-a"}"#]);
        let mut source_maps = source_maps_for("libs/lib-a", &[]);
        merge_with_source_map(
            &mut map,
            r#"{"root":"libs/lib-a","name":"lib-a","targets":{"build":{"metadata":{
                "description":"do stuff","technologies":["tech"]}}}}"#,
            &mut source_maps,
            info("dummy", "dummy.ts"),
        );
        assert_eq!(
            at(&map["libs/lib-a"], &["targets", "build", "metadata"]),
            value(r#"{"description":"do stuff","technologies":["tech"]}"#)
        );
        assert_contains(
            &source_maps["libs/lib-a"],
            &[
                ("targets.build.metadata.description", ("dummy", "dummy.ts")),
                ("targets.build.metadata.technologies", ("dummy", "dummy.ts")),
                (
                    "targets.build.metadata.technologies.0",
                    ("dummy", "dummy.ts"),
                ),
            ],
        );
    }

    #[test]
    fn metadata_is_merged_on_targets() {
        let mut map = root_map(
            &[r#"{"root":"libs/lib-a","name":"lib-a","targets":{"build":{
            "metadata":{"description":"do stuff","technologies":["tech"]}}}}"#],
        );
        let mut source_maps = source_maps_for(
            "libs/lib-a",
            &[
                (
                    "targets.build.metadata.technologies",
                    ("existing", "existing.ts"),
                ),
                (
                    "targets.build.metadata.technologies.0",
                    ("existing", "existing.ts"),
                ),
            ],
        );
        merge_with_source_map(
            &mut map,
            r#"{"root":"libs/lib-a","name":"lib-a","targets":{"build":{"metadata":{
                "description":"do cool stuff","technologies":["tech2"]}}}}"#,
            &mut source_maps,
            info("dummy", "dummy.ts"),
        );
        assert_eq!(
            at(&map["libs/lib-a"], &["targets", "build", "metadata"]),
            value(r#"{"description":"do cool stuff","technologies":["tech","tech2"]}"#)
        );
        assert_contains(
            &source_maps["libs/lib-a"],
            &[
                ("targets.build.metadata.description", ("dummy", "dummy.ts")),
                (
                    "targets.build.metadata.technologies",
                    ("existing", "existing.ts"),
                ),
                (
                    "targets.build.metadata.technologies.0",
                    ("existing", "existing.ts"),
                ),
                (
                    "targets.build.metadata.technologies.1",
                    ("dummy", "dummy.ts"),
                ),
            ],
        );
    }

    #[test]
    fn source_map_adds_new_project_info() {
        let mut map = IndexMap::new();
        let mut source_maps = source_maps_for("libs/lib-a", &[]);
        merge_with_source_map(
            &mut map,
            r#"{"root":"libs/lib-a","name":"lib-a","targets":{"build":{
                "executor":"nx:run-commands","options":{"command":"echo hello"},
                "configurations":{"dev":{"command":"echo dev"},"production":{"command":"echo production"}}}},
                "tags":["a","b"],"implicitDependencies":["lib-b"]}"#,
            &mut source_maps,
            info("dummy", "dummy.ts"),
        );
        let mut keys: Vec<&str> = source_maps["libs/lib-a"]
            .keys()
            .map(String::as_str)
            .collect();
        keys.sort();
        assert_eq!(
            keys,
            [
                "implicitDependencies",
                "implicitDependencies.lib-b",
                "name",
                "root",
                "tags",
                "tags.a",
                "tags.b",
                "targets",
                "targets.build",
                "targets.build.configurations",
                "targets.build.configurations.dev",
                "targets.build.configurations.dev.command",
                "targets.build.configurations.production",
                "targets.build.configurations.production.command",
                "targets.build.executor",
                "targets.build.options",
                "targets.build.options.command",
            ]
        );
        assert!(
            source_maps["libs/lib-a"]
                .values()
                .all(|entry| *entry == info("dummy", "dummy.ts"))
        );
    }

    #[test]
    fn source_map_merges_root_level_properties() {
        let mut map = IndexMap::new();
        let mut source_maps = source_maps_for("libs/lib-a", &[]);
        merge_with_source_map(
            &mut map,
            r#"{"root":"libs/lib-a","name":"lib-a","tags":["a","b"],"projectType":"application"}"#,
            &mut source_maps,
            info("dummy", "dummy.ts"),
        );
        merge_with_source_map(
            &mut map,
            r#"{"root":"libs/lib-a","name":"lib-a","projectType":"library","tags":["c"],"implicitDependencies":["lib-b"]}"#,
            &mut source_maps,
            info("dummy2", "dummy2.ts"),
        );
        assert_files(
            &source_maps,
            "libs/lib-a",
            &[
                ("tags.a", "dummy"),
                ("tags.c", "dummy2"),
                ("projectType", "dummy2"),
                ("implicitDependencies.lib-b", "dummy2"),
            ],
        );
    }

    #[test]
    fn source_map_merges_target_properties_for_compatible_targets() {
        let mut map = IndexMap::new();
        let mut source_maps = source_maps_for("libs/lib-a", &[]);
        merge_with_source_map(
            &mut map,
            r#"{"root":"libs/lib-a","name":"lib-a","targets":{"build":{
                "executor":"nx:run-commands","inputs":["input1"],
                "options":{"command":"echo hello","oldOption":"value"},
                "configurations":{"dev":{"command":"echo dev","oldOption":"old option"}}}}}"#,
            &mut source_maps,
            info("dummy", "dummy.ts"),
        );
        merge_with_source_map(
            &mut map,
            r#"{"root":"libs/lib-a","name":"lib-a","targets":{"build":{
                "inputs":["input2"],"outputs":["output2"],
                "options":{"oldOption":"new value","newOption":"value"},
                "configurations":{"dev":{"command":"echo dev 2","newOption":"new option"},
                    "production":{"command":"echo production"}}}}}"#,
            &mut source_maps,
            info("dummy2", "dummy2.ts"),
        );
        assert_files(
            &source_maps,
            "libs/lib-a",
            &[
                ("targets.build", "dummy"),
                ("targets.build.executor", "dummy"),
                ("targets.build.inputs", "dummy2"),
                ("targets.build.outputs", "dummy2"),
                ("targets.build.options", "dummy2"),
                ("targets.build.options.command", "dummy"),
                ("targets.build.options.oldOption", "dummy2"),
                ("targets.build.options.newOption", "dummy2"),
                ("targets.build.configurations", "dummy2"),
                ("targets.build.configurations.dev.command", "dummy2"),
                ("targets.build.configurations.dev.oldOption", "dummy"),
                ("targets.build.configurations.dev.newOption", "dummy2"),
                ("targets.build.configurations.production.command", "dummy2"),
            ],
        );
    }

    #[test]
    fn source_map_overrides_options_and_configurations_for_incompatible_targets() {
        let mut map = IndexMap::new();
        let mut source_maps = source_maps_for("libs/lib-a", &[]);
        merge_with_source_map(
            &mut map,
            r#"{"root":"libs/lib-a","name":"lib-a","targets":{"build":{
                "executor":"nx:run-commands",
                "options":{"command":"echo hello","oldOption":"value"},
                "configurations":{"dev":{"command":"echo dev","oldOption":"old option"}}}}}"#,
            &mut source_maps,
            info("dummy", "dummy.ts"),
        );
        merge_with_source_map(
            &mut map,
            r#"{"root":"libs/lib-a","name":"lib-a","targets":{"build":{
                "executor":"other-executor","options":{"option1":"option1"},
                "configurations":{"prod":{"command":"echo dev"}}}}}"#,
            &mut source_maps,
            info("dummy2", "dummy2.ts"),
        );
        assert_files(
            &source_maps,
            "libs/lib-a",
            &[
                ("targets.build", "dummy2"),
                ("targets.build.executor", "dummy2"),
                ("targets.build.options", "dummy2"),
                ("targets.build.options.option1", "dummy2"),
                ("targets.build.configurations", "dummy2"),
                ("targets.build.configurations.prod", "dummy2"),
                ("targets.build.configurations.prod.command", "dummy2"),
            ],
        );
        let source_map = &source_maps["libs/lib-a"];
        assert!(!source_map.contains_key("targets.build.configurations.dev"));
        assert!(!source_map.contains_key("targets.build.outputs"));
        assert!(!source_map.contains_key("targets.build.options.command"));
    }

    #[test]
    fn source_map_does_not_merge_top_level_properties_for_incompatible_targets() {
        let mut map = IndexMap::new();
        let mut source_maps = source_maps_for("libs/lib-a", &[]);
        merge_with_source_map(
            &mut map,
            r#"{"root":"libs/lib-a","name":"lib-a","targets":{"build":{
                "executor":"nx:run-commands","inputs":["input1"]}}}"#,
            &mut source_maps,
            info("dummy", "dummy.ts"),
        );
        merge_with_source_map(
            &mut map,
            r#"{"root":"libs/lib-a","name":"lib-a","targets":{"build":{
                "executor":"other-executor","outputs":["output1"]}}}"#,
            &mut source_maps,
            info("dummy2", "dummy2.ts"),
        );
        assert_files(
            &source_maps,
            "libs/lib-a",
            &[
                ("targets.build", "dummy2"),
                ("targets.build.executor", "dummy2"),
                ("targets.build.outputs", "dummy2"),
            ],
        );
        assert!(!source_maps["libs/lib-a"].contains_key("targets.build.inputs"));
    }

    #[test]
    fn source_map_merges_generator_property() {
        let mut map = IndexMap::new();
        let mut source_maps = source_maps_for("libs/lib-a", &[]);
        merge_with_source_map(
            &mut map,
            r#"{"name":"lib-a","root":"libs/lib-a","generators":{
                "@nx/angular:component":{"option1":true,"option2":"true"}}}"#,
            &mut source_maps,
            info("dummy", "dummy.ts"),
        );
        merge_with_source_map(
            &mut map,
            r#"{"name":"lib-a","root":"libs/lib-a","generators":{
                "@nx/angular:component":{"option1":false,"option3":{"nested":3}}}}"#,
            &mut source_maps,
            info("dummy2", "dummy2.ts"),
        );
        assert_files(
            &source_maps,
            "libs/lib-a",
            &[
                ("generators.@nx/angular:component.option1", "dummy2"),
                ("generators.@nx/angular:component.option2", "dummy"),
                ("generators.@nx/angular:component.option3", "dummy2"),
            ],
        );
    }

    #[test]
    fn read_errors_if_multiple_roots_point_to_the_same_project() {
        let dir = tempfile::tempdir().unwrap();
        let mut map = root_map(&[
            r#"{"name":"lib","root":"apps/lib-a"}"#,
            r#"{"name":"lib","root":"apps/lib-b"}"#,
        ]);
        let error =
            read_project_configurations_from_root_map(&mut map, dir.path().to_str().unwrap())
                .unwrap_err();
        assert!(matches!(
            *error,
            ProjectConfigurationError::MultipleProjectsWithSameName(_)
        ));
        assert_eq!(
            error.to_string(),
            "The following projects are defined in multiple locations:\n- lib: \n  - apps/lib-a\n  - apps/lib-b\n\nTo fix this, set a unique name for each project in a project.json inside the project's root. If the project does not currently have a project.json, you can create one that contains only a name."
        );
    }

    #[test]
    fn reads_root_map_into_projects_configurations_form() {
        let dir = tempfile::tempdir().unwrap();
        let mut map = root_map(&[
            r#"{"name":"lib-a","root":"libs/a"}"#,
            r#"{"name":"lib-b","root":"libs/b"}"#,
            r#"{"name":"lib-shared-b","root":"libs/shared/b"}"#,
        ]);
        let projects =
            read_project_configurations_from_root_map(&mut map, dir.path().to_str().unwrap())
                .unwrap();
        assert_eq!(
            json(&projects),
            value(
                r#"{"lib-a":{"name":"lib-a","root":"libs/a"},
                    "lib-b":{"name":"lib-b","root":"libs/b"},
                    "lib-shared-b":{"name":"lib-shared-b","root":"libs/shared/b"}}"#
            )
        );
    }

    #[test]
    fn normalizes_an_empty_root() {
        let mut map = IndexMap::new();
        let root_project = project(r#"{"root":"","name":"root-project"}"#);
        merge_project_configuration_into_root_map(&mut map, root_project, None, None, false, true)
            .unwrap();
        assert_eq!(map.keys().collect::<Vec<_>>(), ["."]);
        assert_eq!(map["."].root, ".");
    }

    #[test]
    fn a_comment_pattern_matches_no_target() {
        let names = vec!["#build".to_string(), "build".to_string()];
        assert!(find_matching_target_names("#*", &names).is_empty());
        assert_eq!(find_matching_target_names("b*", &names), ["build"]);
    }

    #[test]
    fn manager_substitutes_names_renamed_after_registration() {
        let mut manager = ProjectNodesManager::new();
        let source_info = info("project.json", "plugin");
        let mut source_maps = ConfigurationSourceMaps::new();
        manager
            .merge_project_node(
                project(r#"{"root":"libs/a","name":"a","targets":{"build":{}}}"#),
                Some(&mut source_maps),
                Some(&source_info),
                None,
            )
            .unwrap();
        let b: IndexMap<String, OptionalRootProjectConfiguration> = serde_json::from_str(
            r#"{"libs/b":{"root":"libs/b","name":"b","targets":{"build":{"dependsOn":["a:build"]}}}}"#,
        )
        .unwrap();
        manager
            .merge_project_node(
                project(
                    r#"{"root":"libs/b","name":"b","targets":{"build":{"dependsOn":["a:build"]}}}"#,
                ),
                Some(&mut source_maps),
                Some(&source_info),
                None,
            )
            .unwrap();
        manager.register_name_refs(Some(&b)).unwrap();
        manager
            .merge_project_node(
                project(r#"{"root":"libs/a","name":"renamed"}"#),
                Some(&mut source_maps),
                Some(&source_info),
                None,
            )
            .unwrap();
        manager.apply_substitutions();
        assert_eq!(
            at(
                &manager.get_root_map()["libs/b"],
                &["targets", "build", "dependsOn"]
            ),
            value(r#"["renamed:build"]"#)
        );
    }
}
