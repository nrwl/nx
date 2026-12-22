//! project-configuration-utils.spec.ts, run against the Rust merge.

use std::fs;
use std::path::Path;

use indexmap::IndexMap;
use serde::Serialize;
use serde::de::DeserializeOwned;

use super::create_nodes::CreateNodesResultEntry;
use super::merge::{
    ConfigurationError, MergeFatal, ProjectConfigurations, finish_project_configurations,
    merge_create_nodes_results,
};
use super::project_nodes::merge_project_configuration_into_root_map;
use super::source_maps::{ConfigurationSourceMaps, SourceInformation, SourceMap};
use super::target_merging::merge_target_configurations;
use super::target_normalization::ProjectConfigurationError;
use super::value::Value;
use crate::native::config::nx_json::NxJsonConfiguration;
use crate::native::config::project::{ProjectConfiguration, TargetConfiguration};
use crate::native::ipc::relayed::Relayed;
use crate::native::plugins::public_api::CreateNodesResult;

const FIXTURE: &str =
    include_str!("../../../project-graph/utils/__fixtures__/merge-create-nodes-args.json");

fn value(json: &str) -> Value {
    serde_json::from_str(json).unwrap()
}

fn typed<T: DeserializeOwned>(json: &str) -> T {
    serde_json::from_str(json).unwrap()
}

/// `value` read into a typed model, keeping its key order.
fn typed_from<T: DeserializeOwned>(value: &Value) -> T {
    typed(&serde_json::to_string(value).unwrap())
}

/// The serialized JSON shape of `typed`.
fn json(typed: &impl Serialize) -> Value {
    value(&serde_json::to_string(typed).unwrap())
}

fn entry_from(tuple: &Value) -> CreateNodesResultEntry {
    let items = tuple.as_array().expect("a result tuple");
    CreateNodesResultEntry {
        plugin: items[0].as_str().unwrap().into(),
        file: items[1].as_str().unwrap().into(),
        result: typed_from(&items[2]),
        plugin_index: items.get(3).and_then(|i| match i {
            Value::Number(n) => Some(*n as u32),
            _ => None,
        }),
    }
}

/// `CreateNodesResultEntry[][]`, written as the TS tuples.
fn results_of(results: &Value) -> Vec<Vec<CreateNodesResultEntry>> {
    results
        .as_array()
        .unwrap()
        .iter()
        .map(|plugin| plugin.as_array().unwrap().iter().map(entry_from).collect())
        .collect()
}

fn results(json: &str) -> Vec<Vec<CreateNodesResultEntry>> {
    results_of(&value(json))
}

/// What `createNodesFromFiles` hands back for one plugin: `[file, result]` per
/// config file, tagged with the plugin name.
fn plugin_results(plugin: &str, files: &[(&str, &str)]) -> Vec<CreateNodesResultEntry> {
    files
        .iter()
        .map(|(file, result)| CreateNodesResultEntry {
            plugin: plugin.into(),
            file: (*file).into(),
            result: typed(result),
            plugin_index: None,
        })
        .collect()
}

fn si(file: &str, plugin: &str) -> SourceInformation {
    (Some(file.into()), plugin.into())
}

fn run(
    specified: &[Vec<CreateNodesResultEntry>],
    default: &[Vec<CreateNodesResultEntry>],
    nx_json: &NxJsonConfiguration,
    workspace_root: &str,
) -> (
    Result<ProjectConfigurations, MergeFatal>,
    Vec<ConfigurationError>,
) {
    let mut errors = Vec::new();
    let merged =
        merge_create_nodes_results(specified, default, nx_json, &mut errors).and_then(|merged| {
            finish_project_configurations(merged, workspace_root, &|_| None, &mut errors)
        });
    (merged, errors)
}

/// `mergeCreateNodesResults(specified, default, nxJson, '/tmp/test', errors)`.
fn merge(
    specified: &[Vec<CreateNodesResultEntry>],
    default: &[Vec<CreateNodesResultEntry>],
    nx_json: &str,
) -> (ProjectConfigurations, Vec<ConfigurationError>) {
    let (merged, errors) = run(specified, default, &typed(nx_json), "/tmp/test");
    (merged.unwrap(), errors)
}

fn get<'a>(value: &'a Value, path: &[&str]) -> Option<&'a Value> {
    path.iter().try_fold(value, |value, key| value.get(key))
}

fn target(configurations: &ProjectConfigurations, root: &str, name: &str) -> Value {
    json(
        &configurations.projects[root]
            .targets
            .as_ref()
            .expect("targets")[name],
    )
}

fn source_map<'a>(configurations: &'a ProjectConfigurations, root: &str) -> &'a SourceMap {
    &configurations.source_maps[root]
}

fn message(error: &ConfigurationError) -> String {
    match error {
        ConfigurationError::Project(error) => error.to_string(),
        ConfigurationError::MergeNodes { cause, .. } => cause.message.clone(),
        ConfigurationError::CreateNodes(failure) => format!("{failure:?}"),
    }
}

/// No name reference marker is left in `items`.
fn assert_all_resolved(items: &Value) {
    for item in items.as_array().unwrap() {
        assert!(
            item.as_str().is_some_and(|item| !item.contains('\0')),
            "{item:?} is not a resolved name"
        );
    }
}

mod merge_create_nodes_results {
    use super::*;

    #[test]
    fn should_substitute_gradle_style_colon_names_with_project_names_in_depends_on() {
        let fixture = value(FIXTURE);
        let all = results_of(fixture.get("results").unwrap());
        let (merged, _) = run(
            &all[0..1],
            &all[1..2],
            &typed_from(fixture.get("nxJsonConfiguration").unwrap()),
            fixture.get("workspaceRoot").unwrap().as_str().unwrap(),
        );
        let merged = merged.unwrap();
        assert_eq!(
            target(&merged, "apps/my-app", "gradle-test").get("dependsOn"),
            Some(&value(
                r#"["my-app:compileTestJava","my-app:testClasses","my-app:classes","my-app:compileJava","lib-a:jar","lib-b:jar"]"#
            ))
        );
    }

    #[test]
    fn should_attribute_a_project_json_overridden_depends_on_to_project_json_not_the_specified_plugin_that_inferred_the_target()
     {
        let (merged, _) = merge(
            &results(
                r#"[[["@nx/gradle","apps/nx-api/build.gradle.kts",{"projects":{"apps/nx-api":{"name":"nx-api","root":"apps/nx-api","targets":{"processResources":{"executor":"@nx/gradle:gradle","dependsOn":["nx-api:classes"]}}}}}]]]"#,
            ),
            &results(
                r#"[[["nx/core/project-json","apps/nx-api/project.json",{"projects":{"apps/nx-api":{"name":"nx-api","root":"apps/nx-api","targets":{"processResources":{"dependsOn":["nx-packages-client-bundle:bundle","polygraph-bundle:bundle"]}}}}}]]]"#,
            ),
            "{}",
        );

        assert_eq!(
            target(&merged, "apps/nx-api", "processResources").get("dependsOn"),
            Some(&value(
                r#"["nx-packages-client-bundle:bundle","polygraph-bundle:bundle"]"#
            ))
        );

        let project_json = si("apps/nx-api/project.json", "nx/core/project-json");
        let gradle = si("apps/nx-api/build.gradle.kts", "@nx/gradle");
        let sm = source_map(&merged, "apps/nx-api");
        assert_eq!(sm["targets.processResources.dependsOn"], project_json);
        assert_eq!(sm["targets.processResources.dependsOn.0"], project_json);
        assert_eq!(sm["targets.processResources.dependsOn.1"], project_json);
        assert_eq!(sm["targets.processResources"], gradle);
        assert_eq!(sm["targets.processResources.executor"], gradle);
    }

    #[test]
    fn should_not_restore_cache_from_a_target_name_default_the_executor_default_shadowed() {
        let (merged, errors) = merge(
            &[],
            &results(
                r#"[[["nx/core/project-json","libs/a/project.json",{"projects":{"libs/a":{"name":"a","root":"libs/a","targets":{"build":{"executor":"@nx/js:tsc"}}}}}]]]"#,
            ),
            r#"{"targetDefaults":{"build":{"cache":true,"dependsOn":["^build"]},"@nx/js:tsc":{"inputs":["production"]}}}"#,
        );

        assert!(errors.is_empty(), "{errors:?}");
        let build = target(&merged, "libs/a", "build");
        assert_eq!(build.get("inputs"), Some(&value(r#"["production"]"#)));
        assert_eq!(build.get("dependsOn"), None);
        assert_eq!(build.get("cache"), None);
    }

    #[test]
    fn should_not_mutate_default_plugin_results_when_staging_them_for_target_default_synthesis() {
        let (merged, errors) = merge(
            &[],
            &results(
                r#"[
                    [["nx/core/package-json","libs/a/package.json",{"projects":{"libs/a":{"name":"a","root":"libs/a","metadata":{"targetGroups":{"Custom":["echo"]}},"targets":{"echo":{"executor":"nx:run-script","options":{"script":"echo"},"metadata":{"technologies":["npm"]}}}}}}]],
                    [["nx/core/project-json","libs/a/project.json",{"projects":{"libs/a":{"name":"a","root":"libs/a","metadata":{"targetGroups":{"Custom":["lint"]}},"targets":{"echo":{"metadata":{"technologies":["custom"]}}}}}}]]
                ]"#,
            ),
            r#"{"targetDefaults":{"build":{"cache":true}}}"#,
        );

        assert!(errors.is_empty(), "{errors:?}");
        let project = json(&merged.projects["libs/a"]);
        assert_eq!(
            get(&project, &["metadata", "targetGroups"]),
            Some(&value(r#"{"Custom":["echo","lint"]}"#))
        );
        assert_eq!(
            get(&project, &["targets", "echo", "metadata", "technologies"]),
            Some(&value(r#"["npm","custom"]"#))
        );
    }

    #[test]
    fn should_resolve_depends_on_refs_owned_by_default_plugins_when_another_default_plugin_renames_the_referenced_project()
     {
        let (merged, errors) = merge(
            &results(
                r#"[[["@acme/tool","libs/b/tool.config.ts",{"projects":{"libs/b":{"name":"b-old","targets":{"build":{}}}}}]]]"#,
            ),
            &results(
                r#"[[
                    ["nx/core/project-json","libs/a/project.json",{"projects":{"libs/a":{"name":"a","root":"libs/a","targets":{"test":{"dependsOn":["b-old:build"]}}}}}],
                    ["nx/core/project-json","libs/b/project.json",{"projects":{"libs/b":{"name":"b-new","root":"libs/b"}}}]
                ]]"#,
            ),
            "{}",
        );

        assert!(errors.is_empty(), "{errors:?}");
        assert_eq!(
            target(&merged, "libs/a", "test").get("dependsOn"),
            Some(&value(r#"["b-new:build"]"#))
        );
    }

    #[test]
    fn should_resolve_inputs_refs_owned_by_default_plugins_when_another_default_plugin_renames_the_referenced_project()
     {
        let (merged, errors) = merge(
            &results(
                r#"[[["@acme/tool","libs/b/tool.config.ts",{"projects":{"libs/b":{"name":"b-old","targets":{"build":{}}}}}]]]"#,
            ),
            &results(
                r#"[[
                    ["nx/core/project-json","libs/a/project.json",{"projects":{"libs/a":{"name":"a","root":"libs/a","targets":{"test":{"executor":"nx:noop","inputs":[{"input":"default","projects":"b-old"}]}}}}}],
                    ["nx/core/project-json","libs/b/project.json",{"projects":{"libs/b":{"name":"b-new","root":"libs/b"}}}]
                ]]"#,
            ),
            "{}",
        );

        assert!(errors.is_empty(), "{errors:?}");
        assert_eq!(
            target(&merged, "libs/a", "test").get("inputs"),
            Some(&value(r#"[{"input":"default","projects":"b-new"}]"#))
        );
    }

    #[test]
    fn should_promote_forward_refs_introduced_by_one_default_plugin_to_a_project_created_by_another_default_plugin()
     {
        let (merged, errors) = merge(
            &[],
            &results(
                r#"[
                    [["nx/core/package-json","libs/a/package.json",{"projects":{"libs/a":{"name":"a","root":"libs/a","targets":{"test":{"executor":"nx:noop","inputs":[{"input":"default","projects":"b-final"}],"dependsOn":["b-final:build"]}}}}}]],
                    [["nx/core/project-json","libs/b/project.json",{"projects":{"libs/b":{"name":"b-final","root":"libs/b","targets":{"build":{}}}}}]]
                ]"#,
            ),
            "{}",
        );

        assert!(errors.is_empty(), "{errors:?}");
        let test = target(&merged, "libs/a", "test");
        assert_eq!(
            test.get("inputs"),
            Some(&value(r#"[{"input":"default","projects":"b-final"}]"#))
        );
        assert_eq!(test.get("dependsOn"), Some(&value(r#"["b-final:build"]"#)));
        assert_all_resolved(test.get("dependsOn").unwrap());
    }

    #[test]
    fn should_rebind_sentinels_inserted_by_specified_plugins_when_a_default_plugin_spread_merges_their_array()
     {
        let (merged, errors) = merge(
            &results(
                r#"[[["@acme/tool","libs/a/tool.config.ts",{"projects":{"libs/a":{"name":"a","targets":{"build":{"dependsOn":["b-old:build"]}}},"libs/b":{"name":"b-old","targets":{"build":{}}}}}]]]"#,
            ),
            &results(
                r#"[[
                    ["nx/core/project-json","libs/a/project.json",{"projects":{"libs/a":{"name":"a","root":"libs/a","targets":{"build":{"dependsOn":["...","^compile"]}}}}}],
                    ["nx/core/project-json","libs/b/project.json",{"projects":{"libs/b":{"name":"b-new","root":"libs/b"}}}]
                ]]"#,
            ),
            "{}",
        );

        assert!(errors.is_empty(), "{errors:?}");
        let build = target(&merged, "libs/a", "build");
        let depends_on = build.get("dependsOn").unwrap();
        assert_eq!(depends_on, &value(r#"["b-new:build","^compile"]"#));
        assert_all_resolved(depends_on);
    }

    const VITE_BUILD: &str = r#"[[["@nx/vite","libs/my-lib/vite.config.ts",{"projects":{"libs/my-lib":{"name":"my-lib","targets":{"build":{"executor":"@nx/vite:build","inputs":["inferred"],"options":{"configFile":"vite.config.ts"}}}}}}]]]"#;

    #[test]
    fn should_apply_target_defaults_between_specified_and_default_plugin_results() {
        let (merged, errors) = merge(
            &results(VITE_BUILD),
            &results(
                r#"[[["nx/core/project-json","libs/my-lib/project.json",{"projects":{"libs/my-lib":{"name":"my-lib","root":"libs/my-lib"}}}]]]"#,
            ),
            r#"{"targetDefaults":{"@nx/vite:build":{"cache":true,"inputs":["production"]}}}"#,
        );

        let build = target(&merged, "libs/my-lib", "build");
        assert_eq!(build.get("cache"), Some(&Value::Bool(true)));
        assert_eq!(build.get("inputs"), Some(&value(r#"["production"]"#)));
        assert_eq!(
            build.get("options"),
            Some(&value(r#"{"configFile":"vite.config.ts"}"#))
        );
        assert!(errors.is_empty(), "{errors:?}");
    }

    #[test]
    fn should_let_default_plugin_values_override_target_defaults() {
        let (merged, _) = merge(
            &results(VITE_BUILD),
            &results(
                r#"[[["nx/core/project-json","libs/my-lib/project.json",{"projects":{"libs/my-lib":{"name":"my-lib","root":"libs/my-lib","targets":{"build":{"inputs":["explicit"]}}}}}]]]"#,
            ),
            r#"{"targetDefaults":{"@nx/vite:build":{"cache":true,"inputs":["from-defaults"]}}}"#,
        );

        let build = target(&merged, "libs/my-lib", "build");
        assert_eq!(build.get("inputs"), Some(&value(r#"["explicit"]"#)));
        assert_eq!(build.get("cache"), Some(&Value::Bool(true)));
    }

    #[test]
    fn should_resolve_spread_tokens_in_default_plugin_values_against_target_defaults() {
        let (merged, _) = merge(
            &results(VITE_BUILD),
            &results(
                r#"[[["nx/core/project-json","libs/my-lib/project.json",{"projects":{"libs/my-lib":{"name":"my-lib","root":"libs/my-lib","targets":{"build":{"inputs":["explicit","..."]}}}}}]]]"#,
            ),
            r#"{"targetDefaults":{"@nx/vite:build":{"inputs":["from-defaults"]}}}"#,
        );

        assert_eq!(
            target(&merged, "libs/my-lib", "build").get("inputs"),
            Some(&value(r#"["explicit","from-defaults"]"#))
        );
    }

    #[test]
    fn should_resolve_name_refs_in_every_pattern_matched_target_when_a_project_json_pattern_target_spreads_target_defaults()
     {
        let (merged, _) = merge(
            &results(
                r#"[[["fake-atomizer-plugin","e2e/maven/jest.config.ts",{"projects":{"e2e/maven":{"name":"e2e-maven","targets":{"e2e-ci--src/a.test.ts":{"command":"echo a"},"e2e-ci--src/b.test.ts":{"command":"echo b"}}}}}]]]"#,
            ),
            &results(
                r#"[[
                    ["nx/core/project-json","project.json",{"projects":{".":{"name":"@nx/nx-source","root":".","targets":{"populate-storage":{"command":"echo populate"},"local-registry":{"command":"echo registry"}}}}}],
                    ["nx/core/project-json","e2e/maven/project.json",{"projects":{"e2e/maven":{"name":"e2e-maven","root":"e2e/maven","targets":{"e2e-ci--**/**":{"dependsOn":["...","maven-plugin:install"]}}}}}],
                    ["nx/core/project-json","libs/maven-plugin/project.json",{"projects":{"libs/maven-plugin":{"name":"maven-plugin","root":"libs/maven-plugin","targets":{"install":{"command":"echo install"}}}}}]
                ]]"#,
            ),
            r#"{"targetDefaults":{"e2e-ci--**/**":{"dependsOn":["@nx/nx-source:populate-storage","@nx/nx-source:local-registry"]}}}"#,
        );

        let expected = value(
            r#"["@nx/nx-source:populate-storage","@nx/nx-source:local-registry","maven-plugin:install"]"#,
        );
        for name in ["e2e-ci--src/a.test.ts", "e2e-ci--src/b.test.ts"] {
            assert_eq!(
                target(&merged, "e2e/maven", name).get("dependsOn"),
                Some(&expected),
                "{name}"
            );
        }
    }

    /// `readTargetsFromPackageJson` for a private package with a `build`
    /// script that `nx.targets.build` augments: the script target with the
    /// `nx` target merged over it.
    fn package_json_build_targets() -> IndexMap<String, TargetConfiguration> {
        let mut base: TargetConfiguration = typed(
            r#"{"executor":"nx:run-script","options":{"script":"build"},"metadata":{"scriptContent":"echo hi","runCommand":"pnpm run build"}}"#,
        );
        let nx_target: TargetConfiguration =
            typed(r#"{"inputs":["...","{projectRoot}/package.json"]}"#);
        let build =
            merge_target_configurations(&nx_target, Some(&mut base), None, None, None, true)
                .unwrap();
        IndexMap::from([("build".to_string(), build)])
    }

    #[test]
    fn should_resolve_spread_tokens_from_package_json_script_target_augmentation_against_target_defaults()
     {
        let mut result: CreateNodesResult =
            typed(r#"{"projects":{"app-1":{"name":"app-1","root":"app-1"}}}"#);
        let project = &mut result.projects.as_mut().unwrap()["app-1"];
        let mut node = project.read().unwrap();
        node.targets = Some(package_json_build_targets());
        *project = Relayed::of(&node).unwrap();

        let default = vec![vec![CreateNodesResultEntry {
            plugin: "nx/core/package-json-workspaces".into(),
            file: "app-1/package.json".into(),
            result,
            plugin_index: None,
        }]];
        let (merged, errors) = merge(
            &[],
            &default,
            r#"{"targetDefaults":{"build":{"inputs":["{workspaceRoot}/pnpm-lock.yaml"]}}}"#,
        );

        assert_eq!(
            target(&merged, "app-1", "build").get("inputs"),
            Some(&value(
                r#"["{workspaceRoot}/pnpm-lock.yaml","{projectRoot}/package.json"]"#
            ))
        );
        assert!(errors.is_empty(), "{errors:?}");
    }

    #[test]
    fn should_handle_empty_specified_results() {
        let (merged, errors) = merge(
            &[],
            &results(
                r#"[[["nx/core/project-json","libs/my-lib/project.json",{"projects":{"libs/my-lib":{"name":"my-lib","root":"libs/my-lib","targets":{"build":{"executor":"nx:run-commands","options":{"command":"echo build"}}}}}}]]]"#,
            ),
            r#"{"targetDefaults":{"build":{"cache":true}}}"#,
        );

        let build = target(&merged, "libs/my-lib", "build");
        assert_eq!(build.get("executor"), Some(&value(r#""nx:run-commands""#)));
        assert_eq!(build.get("cache"), Some(&Value::Bool(true)));
        assert!(errors.is_empty(), "{errors:?}");
    }

    #[test]
    fn should_handle_empty_default_results() {
        let (merged, errors) = merge(
            &results(
                r#"[[["@nx/vite","libs/my-lib/vite.config.ts",{"projects":{"libs/my-lib":{"name":"my-lib","targets":{"build":{"executor":"@nx/vite:build","options":{"configFile":"vite.config.ts"}}}}}}]]]"#,
            ),
            &[],
            r#"{"targetDefaults":{"@nx/vite:build":{"cache":true}}}"#,
        );

        let build = target(&merged, "libs/my-lib", "build");
        assert_eq!(build.get("executor"), Some(&value(r#""@nx/vite:build""#)));
        assert_eq!(build.get("cache"), Some(&Value::Bool(true)));
        assert!(errors.is_empty(), "{errors:?}");
    }

    #[test]
    fn should_handle_no_target_defaults() {
        let (merged, _) = merge(
            &results(
                r#"[[["@nx/vite","libs/my-lib/vite.config.ts",{"projects":{"libs/my-lib":{"name":"my-lib","targets":{"build":{"executor":"@nx/vite:build","inputs":["inferred"]}}}}}]]]"#,
            ),
            &results(
                r#"[[["nx/core/project-json","libs/my-lib/project.json",{"projects":{"libs/my-lib":{"name":"my-lib","root":"libs/my-lib","targets":{"build":{"inputs":["explicit","..."]}}}}}]]]"#,
            ),
            "{}",
        );

        assert_eq!(
            target(&merged, "libs/my-lib", "build").get("inputs"),
            Some(&value(r#"["explicit","inferred"]"#))
        );
    }

    #[test]
    fn should_apply_projects_filtered_defaults_to_a_project_that_only_a_default_plugin_contributed()
    {
        let (merged, errors) = merge(
            &[],
            &results(
                r#"[[
                    ["nx/core/project-json","libs/lib-a/project.json",{"projects":{"libs/lib-a":{"name":"lib-a","root":"libs/lib-a","tags":["scope:web"],"targets":{"build":{"executor":"nx:noop"}}}}}],
                    ["nx/core/project-json","libs/lib-b/project.json",{"projects":{"libs/lib-b":{"name":"lib-b","root":"libs/lib-b","tags":["scope:api"],"targets":{"build":{"executor":"nx:noop"}}}}}]
                ]]"#,
            ),
            r#"{"targetDefaults":{"build":[{"filter":{"projects":["tag:scope:web"]},"cache":true,"inputs":["web-only"]}]}}"#,
        );

        let lib_a = target(&merged, "libs/lib-a", "build");
        let lib_b = target(&merged, "libs/lib-b", "build");
        assert_eq!(lib_a.get("cache"), Some(&Value::Bool(true)));
        assert_eq!(lib_a.get("inputs"), Some(&value(r#"["web-only"]"#)));
        assert_eq!(lib_b.get("cache"), None);
        assert_eq!(lib_b.get("inputs"), None);
        assert!(errors.is_empty(), "{errors:?}");
    }

    #[test]
    fn should_fall_back_to_a_less_specific_compatible_default_when_the_most_specific_match_is_incompatible()
     {
        let (merged, errors) = merge(
            &results(
                r#"[[["@nx/dotnet","libs/dotnet-lib/MyLib.csproj",{"projects":{"libs/dotnet-lib":{"name":"dotnet-lib","root":"libs/dotnet-lib","targets":{"build":{"command":"dotnet build"}}}}}]]]"#,
            ),
            &[],
            r#"{"targetDefaults":{"build":[{"cache":true,"inputs":["default"]},{"filter":{"executor":"@monodon/rust:build"},"cache":false}]}}"#,
        );

        let build = target(&merged, "libs/dotnet-lib", "build");
        assert_eq!(build.get("executor"), Some(&value(r#""nx:run-commands""#)));
        assert_eq!(build.get("cache"), Some(&Value::Bool(true)));
        assert_eq!(build.get("inputs"), Some(&value(r#"["default"]"#)));
        assert!(errors.is_empty(), "{errors:?}");
    }

    const DOTNET_TEST_NATIVE: &str = r#"[[["@nx/dotnet","libs/dotnet-lib/MyLib.Tests.csproj",{"projects":{"libs/dotnet-lib":{"name":"dotnet-lib","root":"libs/dotnet-lib","targets":{"test-native":{"command":"dotnet test","options":{"cwd":"{projectRoot}"}}}}}}]]]"#;
    const RUST_TEST_NATIVE_DEFAULT: &str = r#"{"targetDefaults":{"test-native":[{"filter":{"executor":"@monodon/rust:test"},"options":{},"cache":true}]}}"#;

    #[test]
    fn should_not_let_a_target_name_keyed_default_with_a_foreign_executor_replace_an_inferred_command_target()
     {
        let (merged, errors) = merge(&results(DOTNET_TEST_NATIVE), &[], RUST_TEST_NATIVE_DEFAULT);

        let test = target(&merged, "libs/dotnet-lib", "test-native");
        assert_eq!(test.get("executor"), Some(&value(r#""nx:run-commands""#)));
        assert_eq!(
            get(&test, &["options", "command"]),
            Some(&value(r#""dotnet test""#))
        );
        assert!(errors.is_empty(), "{errors:?}");
    }

    #[test]
    fn should_keep_a_target_default_contribution_when_an_incompatible_default_plugin_replaces_the_specified_target()
     {
        let (merged, errors) = merge(
            &results(
                r#"[[["@nx/dotnet","libs/poly-lib/MyLib.Tests.csproj",{"projects":{"libs/poly-lib":{"name":"poly-lib","root":"libs/poly-lib","targets":{"test-native":{"command":"dotnet test"}}}}}]]]"#,
            ),
            &results(
                r#"[[["@monodon/rust","libs/poly-lib/Cargo.toml",{"projects":{"libs/poly-lib":{"name":"poly-lib","root":"libs/poly-lib","targets":{"test-native":{"executor":"@monodon/rust:test","options":{"release":true}}}}}}]]]"#,
            ),
            r#"{"targetDefaults":{"test-native":{"outputs":["{projectRoot}/dist"]}}}"#,
        );

        let test = target(&merged, "libs/poly-lib", "test-native");
        assert_eq!(
            test.get("executor"),
            Some(&value(r#""@monodon/rust:test""#))
        );
        assert_eq!(test.get("options"), Some(&value(r#"{"release":true}"#)));
        assert_eq!(
            test.get("outputs"),
            Some(&value(r#"["{projectRoot}/dist"]"#))
        );
        assert!(errors.is_empty(), "{errors:?}");
    }

    #[test]
    fn should_not_apply_a_target_name_keyed_default_with_a_foreign_executor_when_project_json_declares_an_empty_target_alongside_an_inferred_command_target()
     {
        let (merged, errors) = merge(
            &results(DOTNET_TEST_NATIVE),
            &results(
                r#"[[["nx/core/project-json","libs/dotnet-lib/project.json",{"projects":{"libs/dotnet-lib":{"name":"dotnet-lib","root":"libs/dotnet-lib","targets":{"test-native":{}}}}}]]]"#,
            ),
            RUST_TEST_NATIVE_DEFAULT,
        );

        let test = target(&merged, "libs/dotnet-lib", "test-native");
        assert_eq!(test.get("executor"), Some(&value(r#""nx:run-commands""#)));
        assert_eq!(
            get(&test, &["options", "command"]),
            Some(&value(r#""dotnet test""#))
        );
        assert!(errors.is_empty(), "{errors:?}");
    }

    #[test]
    fn should_apply_target_defaults_when_project_json_overrides_an_inferred_run_commands_target_with_different_commands_36067()
     {
        let (merged, errors) = merge(
            &results(
                r#"[[["@nx/vite","packages/graphql-schema/vite.config.ts",{"projects":{"packages/graphql-schema":{"name":"graphql-schema","root":"packages/graphql-schema","targets":{"build":{"executor":"nx:run-commands","options":{"command":"vite build"},"cache":true,"inputs":["inferred-input"],"outputs":["{projectRoot}/dist-inferred"]}}}}}]]]"#,
            ),
            &results(
                r#"[[["nx/core/project-json","packages/graphql-schema/project.json",{"projects":{"packages/graphql-schema":{"name":"graphql-schema","root":"packages/graphql-schema","targets":{"build":{"executor":"nx:run-commands","options":{"cwd":"packages/graphql-schema","commands":["vite build > /dev/null","tsgo -p tsconfig.lib.json"],"parallel":false}}}}}}]]]"#,
            ),
            r#"{"targetDefaults":{"build":{"dependsOn":["generate","^build"],"cache":true,"inputs":["production","^production"],"outputs":["{projectRoot}/dist"]}}}"#,
        );

        let build = target(&merged, "packages/graphql-schema", "build");
        assert_eq!(
            get(&build, &["options", "commands"]),
            Some(&value(
                r#"["vite build > /dev/null","tsgo -p tsconfig.lib.json"]"#
            ))
        );
        assert_eq!(
            build.get("dependsOn"),
            Some(&value(r#"["generate","^build"]"#))
        );
        assert_eq!(build.get("cache"), Some(&Value::Bool(true)));
        assert_eq!(
            build.get("inputs"),
            Some(&value(r#"["production","^production"]"#))
        );
        assert_eq!(
            build.get("outputs"),
            Some(&value(r#"["{projectRoot}/dist"]"#))
        );
        assert!(errors.is_empty(), "{errors:?}");
    }

    #[test]
    fn should_apply_target_defaults_options_to_an_inferred_target_that_is_not_redeclared_36700() {
        let (merged, errors) = merge(
            &results(
                r#"[[["@nx/js/typescript","packages/a/tsconfig.lib.json",{"projects":{"packages/a":{"name":"a","root":"packages/a","targets":{"build":{"command":"tsc --build tsconfig.lib.json","options":{"cwd":"packages/a"},"cache":true,"inputs":["inferred-input"],"outputs":["{projectRoot}/dist"]}}}}}]]]"#,
            ),
            &[],
            r#"{"targetDefaults":{"build":{"cache":true,"inputs":["production"],"outputs":["{projectRoot}/MARKER-OUTPUT"],"options":{"command":"echo FROM-TARGET-DEFAULTS"}}}}"#,
        );

        let build = target(&merged, "packages/a", "build");
        assert_eq!(
            build.get("options"),
            Some(&value(
                r#"{"command":"echo FROM-TARGET-DEFAULTS","cwd":"packages/a"}"#
            ))
        );
        assert_eq!(
            build.get("outputs"),
            Some(&value(r#"["{projectRoot}/MARKER-OUTPUT"]"#))
        );
        assert_eq!(build.get("inputs"), Some(&value(r#"["production"]"#)));
        assert_eq!(build.get("cache"), Some(&Value::Bool(true)));
        assert_eq!(build.get("executor"), Some(&value(r#""nx:run-commands""#)));
        assert!(errors.is_empty(), "{errors:?}");
    }

    #[test]
    fn should_apply_a_target_defaults_commands_array_to_an_inferred_target_that_is_not_redeclared()
    {
        let (merged, errors) = merge(
            &results(
                r#"[[["@nx/js/typescript","packages/a/tsconfig.lib.json",{"projects":{"packages/a":{"name":"a","root":"packages/a","targets":{"build":{"executor":"nx:run-commands","options":{"commands":["tsc --build tsconfig.lib.json"]}}}}}}]]]"#,
            ),
            &[],
            r#"{"targetDefaults":{"build":{"options":{"commands":["tsdown","tsc --emitDeclarationOnly"]}}}}"#,
        );

        assert_eq!(
            target(&merged, "packages/a", "build").get("options"),
            Some(&value(
                r#"{"commands":["tsdown","tsc --emitDeclarationOnly"]}"#
            ))
        );
        assert!(errors.is_empty(), "{errors:?}");
    }

    #[test]
    fn should_let_an_inferred_target_keep_its_command_when_the_target_defaults_entry_names_no_command()
     {
        let (merged, errors) = merge(
            &results(
                r#"[[["@nx/js/typescript","packages/a/tsconfig.lib.json",{"projects":{"packages/a":{"name":"a","root":"packages/a","targets":{"build":{"executor":"nx:run-commands","options":{"command":"tsc --build tsconfig.lib.json","color":false}}}}}}]]]"#,
            ),
            &[],
            r#"{"targetDefaults":{"build":{"cache":true,"options":{"color":true,"parallel":false}}}}"#,
        );

        let build = target(&merged, "packages/a", "build");
        assert_eq!(
            build.get("options"),
            Some(&value(
                r#"{"command":"tsc --build tsconfig.lib.json","color":true,"parallel":false}"#
            ))
        );
        assert_eq!(build.get("cache"), Some(&Value::Bool(true)));
        assert!(errors.is_empty(), "{errors:?}");
    }

    #[test]
    fn should_let_project_json_override_a_target_defaults_command_while_its_other_fields_still_apply_36067()
     {
        let (merged, errors) = merge(
            &results(
                r#"[[["@nx/js/typescript","packages/a/tsconfig.lib.json",{"projects":{"packages/a":{"name":"a","root":"packages/a","targets":{"build":{"executor":"nx:run-commands","options":{"command":"tsc --build tsconfig.lib.json"}}}}}}]]]"#,
            ),
            &results(
                r#"[[["nx/core/project-json","packages/a/project.json",{"projects":{"packages/a":{"name":"a","root":"packages/a","targets":{"build":{"executor":"nx:run-commands","options":{"commands":["tsdown"],"cwd":"packages/a"}}}}}}]]]"#,
            ),
            r#"{"targetDefaults":{"build":{"cache":true,"outputs":["{projectRoot}/MARKER-OUTPUT"],"options":{"command":"echo FROM-TARGET-DEFAULTS"}}}}"#,
        );

        let build = target(&merged, "packages/a", "build");
        assert_eq!(
            get(&build, &["options", "commands"]),
            Some(&value(r#"["tsdown"]"#))
        );
        assert_eq!(
            get(&build, &["options", "cwd"]),
            Some(&value(r#""packages/a""#))
        );
        assert_eq!(get(&build, &["options", "command"]), None);
        assert_eq!(build.get("cache"), Some(&Value::Bool(true)));
        assert_eq!(
            build.get("outputs"),
            Some(&value(r#"["{projectRoot}/MARKER-OUTPUT"]"#))
        );
        assert!(errors.is_empty(), "{errors:?}");
    }

    #[test]
    fn should_apply_a_target_defaults_command_shorthand_to_an_inferred_target_that_is_not_redeclared()
     {
        let (merged, errors) = merge(
            &results(
                r#"[[["@nx/js/typescript","packages/a/tsconfig.lib.json",{"projects":{"packages/a":{"name":"a","root":"packages/a","targets":{"build":{"command":"tsc --build tsconfig.lib.json","options":{"cwd":"packages/a"},"cache":true,"inputs":["inferred-input"],"outputs":["{projectRoot}/dist"]}}}}}]]]"#,
            ),
            &[],
            r#"{"targetDefaults":{"build":{"command":"echo FROM-TARGET-DEFAULTS"}}}"#,
        );

        let build = target(&merged, "packages/a", "build");
        assert_eq!(
            build.get("options"),
            Some(&value(
                r#"{"cwd":"packages/a","command":"echo FROM-TARGET-DEFAULTS"}"#
            ))
        );
        assert_eq!(build.get("cache"), Some(&Value::Bool(true)));
        assert_eq!(build.get("inputs"), Some(&value(r#"["inferred-input"]"#)));
        assert_eq!(
            build.get("outputs"),
            Some(&value(r#"["{projectRoot}/dist"]"#))
        );
        assert!(errors.is_empty(), "{errors:?}");
    }

    #[test]
    fn should_merge_multiple_specified_plugins_contributing_to_the_same_project() {
        let (merged, errors) = merge(
            &results(
                r#"[
                    [["@nx/vite","libs/my-lib/vite.config.ts",{"projects":{"libs/my-lib":{"name":"my-lib","targets":{"build":{"executor":"@nx/vite:build","options":{"configFile":"vite.config.ts"}}}}}}]],
                    [["@nx/eslint","libs/my-lib/.eslintrc.json",{"projects":{"libs/my-lib":{"targets":{"lint":{"executor":"@nx/eslint:lint"}}}}}]]
                ]"#,
            ),
            &[],
            "{}",
        );

        assert_eq!(
            target(&merged, "libs/my-lib", "build").get("executor"),
            Some(&value(r#""@nx/vite:build""#))
        );
        assert_eq!(
            target(&merged, "libs/my-lib", "lint").get("executor"),
            Some(&value(r#""@nx/eslint:lint""#))
        );
        assert!(errors.is_empty(), "{errors:?}");
    }

    #[test]
    fn should_attribute_target_level_keys_that_yield_to_base_via_spread_to_the_base_source_not_the_default_plugin()
     {
        let (merged, _) = merge(
            &results(
                r#"[[["@acme/tool","libs/a/tool.config.ts",{"projects":{"libs/a":{"name":"a","root":"libs/a","targets":{"build":{"executor":"nx:run-commands","cache":false}}}}}]]]"#,
            ),
            &results(
                r#"[[["nx/core/project-json","libs/a/project.json",{"projects":{"libs/a":{"name":"a","root":"libs/a","targets":{"build":{"cache":true,"...":true}}}}}]]]"#,
            ),
            "{}",
        );

        assert_eq!(
            target(&merged, "libs/a", "build").get("cache"),
            Some(&Value::Bool(false))
        );
        assert_eq!(
            source_map(&merged, "libs/a")["targets.build.cache"],
            si("libs/a/tool.config.ts", "@acme/tool")
        );
    }

    #[test]
    fn should_attribute_spread_shadowed_configuration_properties_to_the_base_not_the_new_plugin() {
        let (merged, _) = merge(
            &results(
                r#"[
                    [["@acme/base","libs/a/base.config.ts",{"projects":{"libs/a":{"name":"a","root":"libs/a","targets":{"build":{"executor":"@acme/build","configurations":{"prod":{"minify":false,"sourceMap":true}}}}}}}]],
                    [["@acme/extend","libs/a/extend.config.ts",{"projects":{"libs/a":{"targets":{"build":{"configurations":{"prod":{"minify":true,"...":true}}}}}}}]]
                ]"#,
            ),
            &[],
            "{}",
        );

        assert_eq!(
            get(
                &target(&merged, "libs/a", "build"),
                &["configurations", "prod"]
            ),
            Some(&value(r#"{"minify":false,"sourceMap":true}"#))
        );
        let sm = source_map(&merged, "libs/a");
        let base = si("libs/a/base.config.ts", "@acme/base");
        assert_eq!(sm["targets.build.configurations.prod.minify"], base);
        assert_eq!(sm["targets.build.configurations.prod.sourceMap"], base);
    }

    mod target_defaults_source_map_attribution {
        use super::*;

        fn vite_plugin_result(tags: Option<&str>) -> Vec<Vec<CreateNodesResultEntry>> {
            let tags = tags.map(|t| format!(r#""tags":{t},"#)).unwrap_or_default();
            results(&format!(
                r#"[[["@nx/vite/plugin","libs/a/vite.config.ts",{{"projects":{{"libs/a":{{"name":"a","root":"libs/a",{tags}"targets":{{"build":{{"executor":"@nx/vite:build"}}}}}}}}}}]]]"#
            ))
        }

        fn plugin() -> SourceInformation {
            si("libs/a/vite.config.ts", "@nx/vite/plugin")
        }

        fn target_defaults(location: &str) -> SourceInformation {
            si(location, "nx/target-defaults")
        }

        #[test]
        fn attributes_the_target_node_and_executor_to_a_default_plugin_project_json_not_target_defaults()
         {
            let (merged, _) = merge(
                &[],
                &results(
                    r#"[[["nx/core/project-json","libs/a/project.json",{"projects":{"libs/a":{"name":"a","root":"libs/a","targets":{"build":{"executor":"@nx/js:tsc"}}}}}]]]"#,
                ),
                r#"{"targetDefaults":{"build":{"cache":true}}}"#,
            );

            let sm = source_map(&merged, "libs/a");
            let project_json = si("libs/a/project.json", "nx/core/project-json");
            assert_eq!(sm["targets.build"], project_json);
            assert_eq!(sm["targets.build.executor"], project_json);
            assert_eq!(
                sm["targets.build.cache"],
                target_defaults("nx.json#targetDefaults.build")
            );
        }

        #[test]
        fn attributes_a_run_commands_options_identity_stamped_onto_a_default_plugin_winner_to_the_plugin_not_target_defaults_36067()
         {
            let (merged, _) = merge(
                &results(
                    r#"[[["@nx/vite/plugin","libs/a/vite.config.ts",{"projects":{"libs/a":{"name":"a","root":"libs/a","targets":{"build":{"executor":"nx:run-commands","options":{"command":"vite build"}}}}}}]]]"#,
                ),
                &results(
                    r#"[[["nx/core/project-json","libs/a/project.json",{"projects":{"libs/a":{"name":"a","root":"libs/a","targets":{"build":{"executor":"nx:run-commands","options":{"commands":["vite build > /dev/null"]}}}}}}]]]"#,
                ),
                r#"{"targetDefaults":{"build":{"cache":true}}}"#,
            );

            assert_eq!(
                source_map(&merged, "libs/a")["targets.build.options.commands"],
                si("libs/a/project.json", "nx/core/project-json")
            );
        }

        #[test]
        fn attributes_the_target_node_to_a_specified_plugin_not_target_defaults() {
            let (merged, _) = merge(
                &vite_plugin_result(None),
                &[],
                r#"{"targetDefaults":{"build":{"cache":true}}}"#,
            );
            let sm = source_map(&merged, "libs/a");
            assert_eq!(sm["targets.build"], plugin());
            assert_eq!(sm["targets.build.executor"], plugin());
        }

        #[test]
        fn keeps_the_plugin_executor_attribution_while_crediting_a_target_default_introduced_field_object_form()
         {
            let (merged, _) = merge(
                &vite_plugin_result(None),
                &[],
                r#"{"targetDefaults":{"build":{"cache":true}}}"#,
            );

            let build = target(&merged, "libs/a", "build");
            assert_eq!(build.get("executor"), Some(&value(r#""@nx/vite:build""#)));
            assert_eq!(build.get("cache"), Some(&Value::Bool(true)));

            let sm = source_map(&merged, "libs/a");
            assert_eq!(sm["targets.build.executor"], plugin());
            assert_eq!(
                sm["targets.build.cache"],
                target_defaults("nx.json#targetDefaults.build")
            );
        }

        #[test]
        fn attributes_each_matching_array_entry_to_its_own_element_location() {
            let (merged, _) = merge(
                &vite_plugin_result(None),
                &[],
                r#"{"targetDefaults":{"build":[{"cache":true},{"filter":{"plugin":"@nx/vite/plugin"},"inputs":["vite.config.ts"]}]}}"#,
            );

            let build = target(&merged, "libs/a", "build");
            assert_eq!(build.get("cache"), Some(&Value::Bool(true)));
            assert_eq!(build.get("inputs"), Some(&value(r#"["vite.config.ts"]"#)));

            let sm = source_map(&merged, "libs/a");
            assert_eq!(sm["targets.build.executor"], plugin());
            assert_eq!(
                sm["targets.build.cache"],
                target_defaults("nx.json#targetDefaults.build[0]")
            );
            assert_eq!(
                sm["targets.build.inputs"],
                target_defaults("nx.json#targetDefaults.build[1]")
            );
        }

        #[test]
        fn credits_the_target_default_for_an_executor_the_plugin_did_not_author() {
            let (merged, _) = merge(
                &results(
                    r#"[[["@nx/vite/plugin","libs/a/vite.config.ts",{"projects":{"libs/a":{"name":"a","root":"libs/a","targets":{"build":{"options":{"foo":1}}}}}}]]]"#,
                ),
                &[],
                r#"{"targetDefaults":{"build":{"executor":"nx:run-commands","cache":true}}}"#,
            );

            assert_eq!(
                target(&merged, "libs/a", "build").get("executor"),
                Some(&value(r#""nx:run-commands""#))
            );
            assert_eq!(
                source_map(&merged, "libs/a")["targets.build.executor"],
                target_defaults("nx.json#targetDefaults.build")
            );
        }

        #[test]
        fn does_not_reattribute_a_scalar_a_target_default_re_stamps_to_the_same_value() {
            let (merged, _) = merge(
                &results(
                    r#"[[["@nx/vite/plugin","libs/a/vite.config.ts",{"projects":{"libs/a":{"name":"a","root":"libs/a","targets":{"build":{"executor":"@nx/vite:build","cache":true}}}}}]]]"#,
                ),
                &[],
                r#"{"targetDefaults":{"build":{"cache":true}}}"#,
            );

            assert_eq!(
                source_map(&merged, "libs/a")["targets.build.cache"],
                plugin()
            );
        }

        #[test]
        fn reattributes_a_scalar_a_target_default_actually_changes() {
            let (merged, _) = merge(
                &results(
                    r#"[[["@nx/vite/plugin","libs/a/vite.config.ts",{"projects":{"libs/a":{"name":"a","root":"libs/a","targets":{"build":{"executor":"@nx/vite:build","cache":false}}}}}]]]"#,
                ),
                &[],
                r#"{"targetDefaults":{"build":{"cache":true}}}"#,
            );

            assert_eq!(
                target(&merged, "libs/a", "build").get("cache"),
                Some(&Value::Bool(true))
            );
            assert_eq!(
                source_map(&merged, "libs/a")["targets.build.cache"],
                target_defaults("nx.json#targetDefaults.build")
            );
        }

        #[test]
        fn attributes_a_projects_filtered_default_by_element_matching_on_tags() {
            let (merged, _) = merge(
                &vite_plugin_result(Some(r#"["web"]"#)),
                &[],
                r#"{"targetDefaults":{"build":[{"filter":{"projects":["tag:web"]},"outputs":["{workspaceRoot}/dist"]}]}}"#,
            );

            assert_eq!(
                target(&merged, "libs/a", "build").get("outputs"),
                Some(&value(r#"["{workspaceRoot}/dist"]"#))
            );
            let sm = source_map(&merged, "libs/a");
            assert_eq!(sm["targets.build.executor"], plugin());
            assert_eq!(
                sm["targets.build.outputs"],
                target_defaults("nx.json#targetDefaults.build[0]")
            );
        }

        #[test]
        fn does_not_apply_or_attribute_a_projects_filtered_default_that_does_not_match() {
            let (merged, _) = merge(
                &vite_plugin_result(Some(r#"["web"]"#)),
                &[],
                r#"{"targetDefaults":{"build":[{"filter":{"projects":["tag:api"]},"outputs":["{workspaceRoot}/dist"]}]}}"#,
            );

            assert_eq!(target(&merged, "libs/a", "build").get("outputs"), None);
            assert_eq!(
                source_map(&merged, "libs/a").get("targets.build.outputs"),
                None
            );
        }

        #[test]
        fn attributes_the_executor_key_default_and_leaves_the_name_key_default_unconsulted() {
            let (merged, _) = merge(
                &vite_plugin_result(None),
                &[],
                r#"{"targetDefaults":{"@nx/vite:build":{"cache":true},"build":{"inputs":["should-not-apply"]}}}"#,
            );

            let build = target(&merged, "libs/a", "build");
            assert_eq!(build.get("cache"), Some(&Value::Bool(true)));
            assert_eq!(build.get("inputs"), None);

            let sm = source_map(&merged, "libs/a");
            assert_eq!(sm["targets.build.executor"], plugin());
            assert_eq!(
                sm["targets.build.cache"],
                target_defaults("nx.json#targetDefaults.@nx/vite:build")
            );
            assert_eq!(sm.get("targets.build.inputs"), None);
        }
    }
}

/// `createProjectConfigurationsWithPlugins`, from the merge on: each plugin's
/// results are what its `createNodes` would return for the files given.
mod create_project_configurations {
    use super::*;

    /// `fake-targets-plugin`: a run-commands `build` target per project.json.
    fn fake_targets_plugin(files: &[&str]) -> Vec<CreateNodesResultEntry> {
        let results: Vec<(String, String)> = files
            .iter()
            .map(|file| {
                let root = Path::new(file).parent().unwrap().to_str().unwrap();
                (
                    file.to_string(),
                    format!(
                        r#"{{"projects":{{"{root}":{{"root":"{root}","targets":{{"build":{{"executor":"nx:run-commands","options":{{"command":"echo {{projectName}} @ {{projectRoot}}"}}}}}}}}}}}}"#
                    ),
                )
            })
            .collect();
        let pairs: Vec<(&str, &str)> = results
            .iter()
            .map(|(f, r)| (f.as_str(), r.as_str()))
            .collect();
        plugin_results("fake-targets-plugin", &pairs)
    }

    /// `fake-tag-plugin`: tags each lib `fake-lib`, keyed by its name.
    fn fake_tag_plugin(files: &[&str]) -> Vec<CreateNodesResultEntry> {
        let results: Vec<(String, String)> = files
            .iter()
            .map(|file| {
                let name = file.split('/').nth(1).unwrap();
                (
                    file.to_string(),
                    format!(
                        r#"{{"projects":{{"{name}":{{"name":"{name}","root":"libs/{name}","tags":["fake-lib"]}}}}}}"#
                    ),
                )
            })
            .collect();
        let pairs: Vec<(&str, &str)> = results
            .iter()
            .map(|(f, r)| (f.as_str(), r.as_str()))
            .collect();
        plugin_results("fake-tag-plugin", &pairs)
    }

    fn same_name_plugin(files: &[&str]) -> Vec<CreateNodesResultEntry> {
        let results: Vec<(String, String)> = files
            .iter()
            .map(|file| {
                let root = Path::new(file).parent().unwrap().to_str().unwrap();
                (
                    file.to_string(),
                    format!(
                        r#"{{"projects":{{"{root}":{{"root":"{root}","name":"same-name"}}}}}}"#
                    ),
                )
            })
            .collect();
        let pairs: Vec<(&str, &str)> = results
            .iter()
            .map(|(f, r)| (f.as_str(), r.as_str()))
            .collect();
        plugin_results("same-name-plugin", &pairs)
    }

    /// The configurations and collected errors, as
    /// `createProjectConfigurationsWithPlugins` resolves or rejects with them.
    fn create(
        workspace_root: &Path,
        nx_json: &str,
        specified: Vec<Vec<CreateNodesResultEntry>>,
        default: Vec<Vec<CreateNodesResultEntry>>,
    ) -> (
        Result<ProjectConfigurations, MergeFatal>,
        Vec<ConfigurationError>,
    ) {
        run(
            &specified,
            &default,
            &typed(nx_json),
            workspace_root.to_str().unwrap(),
        )
    }

    fn workspace() -> tempfile::TempDir {
        tempfile::tempdir().unwrap()
    }

    #[test]
    fn should_normalize_targets() {
        let root = workspace();
        let (merged, errors) = create(
            root.path(),
            "{}",
            vec![
                fake_targets_plugin(&["libs/a/project.json"]),
                fake_tag_plugin(&["libs/a/project.json"]),
            ],
            vec![],
        );
        assert!(errors.is_empty(), "{errors:?}");
        assert_eq!(
            target(&merged.unwrap(), "libs/a", "build"),
            value(
                r#"{"configurations":{},"executor":"nx:run-commands","options":{"command":"echo a @ libs/a"},"parallelism":true}"#
            )
        );
    }

    #[test]
    fn should_validate_that_project_names_are_unique() {
        let root = workspace();
        let (_, errors) = create(
            root.path(),
            "{}",
            vec![],
            vec![same_name_plugin(&[
                "libs/a/project.json",
                "libs/b/project.json",
                "libs/c/project.json",
            ])],
        );
        let [
            ConfigurationError::Project(ProjectConfigurationError::MultipleProjectsWithSameName(
                error,
            )),
        ] = errors.as_slice()
        else {
            panic!("expected one MultipleProjectsWithSameNameError, got {errors:?}");
        };
        assert_eq!(
            error.to_string(),
            "The following projects are defined in multiple locations:\n- same-name: \n  - libs/a\n  - libs/b\n  - libs/c\n\nTo fix this, set a unique name for each project in a project.json inside the project's root. If the project does not currently have a project.json, you can create one that contains only a name."
        );
    }

    #[test]
    fn should_validate_that_projects_have_a_name() {
        let root = workspace();
        let (_, errors) = create(
            root.path(),
            "{}",
            vec![],
            vec![fake_targets_plugin(&[
                "libs/a/project.json",
                "libs/b/project.json",
                "libs/c/project.json",
            ])],
        );
        let [ConfigurationError::Project(ProjectConfigurationError::ProjectsWithNoName(error))] =
            errors.as_slice()
        else {
            panic!("expected one ProjectsWithNoNameError, got {errors:?}");
        };
        assert_eq!(
            error.to_string(),
            "The projects in the following directories have no name provided:\n  - libs/a\n  - libs/b\n  - libs/c"
        );
    }

    mod unnamed_projects_with_a_package_json {
        use super::*;

        fn write(dir: &Path, path: &str, contents: &str) {
            let path = dir.join(path);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, contents).unwrap();
        }

        #[test]
        fn should_read_the_name_from_the_package_json_under_the_workspace_root() {
            let root = workspace();
            write(root.path(), "libs/a/package.json", r#"{"name":"pkg-a"}"#);

            let (merged, errors) = create(
                root.path(),
                "{}",
                vec![],
                vec![fake_targets_plugin(&["libs/a/project.json"])],
            );

            assert!(errors.is_empty(), "{errors:?}");
            assert_eq!(
                merged.unwrap().projects["libs/a"].name.as_deref(),
                Some("pkg-a")
            );
        }

        #[test]
        fn should_validate_that_names_read_from_package_json_are_unique() {
            let root = workspace();
            write(
                root.path(),
                "libs/a/package.json",
                r#"{"name":"same-name"}"#,
            );
            write(
                root.path(),
                "libs/b/package.json",
                r#"{"name":"same-name"}"#,
            );

            let (_, errors) = create(
                root.path(),
                "{}",
                vec![],
                vec![fake_targets_plugin(&[
                    "libs/a/project.json",
                    "libs/b/project.json",
                ])],
            );

            let [
                ConfigurationError::Project(
                    ProjectConfigurationError::MultipleProjectsWithSameName(error),
                ),
            ] = errors.as_slice()
            else {
                panic!("expected one MultipleProjectsWithSameNameError, got {errors:?}");
            };
            assert_eq!(
                error.to_string(),
                "The following projects are defined in multiple locations:\n- same-name: \n  - libs/a\n  - libs/b\n\nTo fix this, set a unique name for each project in a project.json inside the project's root. If the project does not currently have a project.json, you can create one that contains only a name."
            );
        }
    }

    #[test]
    fn should_provide_helpful_error_if_project_has_task_containing_cache_and_continuous() {
        let root = workspace();
        let (_, errors) = create(
            root.path(),
            "{}",
            vec![],
            vec![plugin_results(
                "invalid-cache-plugin",
                &[(
                    "libs/my-lib/project.json",
                    r#"{"projects":{"libs/my-lib":{"name":"my-lib","root":"libs/my-lib","targets":{"build":{"executor":"nx:run-commands","options":{"command":"echo foo"},"cache":true,"continuous":true}}}}}"#,
                )],
            )],
        );

        let messages: Vec<String> = errors.iter().map(message).collect();
        assert_eq!(
            messages,
            [
                "[Configuration Error]:\nErrors detected in targets of project \"my-lib\":\n- \"build\" has both \"cache\" and \"continuous\" set to true. Continuous targets cannot be cached. Please remove the \"cache\" property."
            ]
        );
    }

    #[test]
    fn should_correctly_set_source_maps() {
        let root = workspace();
        let (merged, errors) = create(
            root.path(),
            "{}",
            vec![
                fake_targets_plugin(&["libs/a/project.json"]),
                fake_tag_plugin(&["libs/a/project.json"]),
            ],
            vec![],
        );
        assert!(errors.is_empty(), "{errors:?}");

        let tag = si("libs/a/project.json", "fake-tag-plugin");
        let targets = si("libs/a/project.json", "fake-targets-plugin");
        let mut expected = SourceMap::new();
        for key in ["name", "root", "tags", "tags.fake-lib"] {
            expected.insert(key.into(), tag.clone());
        }
        for key in [
            "targets",
            "targets.build",
            "targets.build.executor",
            "targets.build.options",
            "targets.build.options.command",
        ] {
            expected.insert(key.into(), targets.clone());
        }
        let mut expected_maps = ConfigurationSourceMaps::new();
        expected_maps.insert("libs/a".into(), expected);

        assert_eq!(merged.unwrap().source_maps, expected_maps);
    }

    fn assert_workspace_root_token_error(
        merged: Result<ProjectConfigurations, MergeFatal>,
        errors: &[ConfigurationError],
        identifier: &str,
    ) {
        // The TS rejects with the error itself, not a collected one.
        let error = match merged {
            Err(fatal) => fatal.to_string(),
            Ok(_) => panic!("expected the merge to fail, collected {errors:?}"),
        };
        assert!(
            error.contains("The {workspaceRoot} token is only valid at the beginning of an option"),
            "{error}"
        );
        assert!(error.contains(identifier), "{error}");
    }

    #[test]
    fn should_include_project_and_target_context_in_error_message_when_plugin_returns_invalid_workspace_root_token()
     {
        let root = workspace();
        let (merged, errors) = create(
            root.path(),
            "{}",
            vec![],
            vec![plugin_results(
                "invalid-token-plugin",
                &[(
                    "libs/my-app/project.json",
                    r#"{"projects":{"libs/my-app":{"name":"my-app","root":"libs/my-app","targets":{"build":{"executor":"nx:run-commands","options":{"command":"echo foo/{workspaceRoot}/bar"}}}}}}"#,
                )],
            )],
        );
        assert_workspace_root_token_error(merged, &errors, "libs/my-app:build");
    }

    #[test]
    fn should_include_nx_json_context_in_error_message_when_target_defaults_have_invalid_workspace_root_token()
     {
        let root = workspace();
        let (merged, errors) = create(
            root.path(),
            r#"{"targetDefaults":{"test":{"options":{"config":"path/{workspaceRoot}/config.json"}}}}"#,
            vec![],
            vec![plugin_results(
                "simple-plugin",
                &[(
                    "libs/my-lib/project.json",
                    r#"{"projects":{"libs/my-lib":{"name":"my-lib","root":"libs/my-lib","targets":{"test":{"executor":"nx:run-commands","options":{"command":"echo test"}}}}}}"#,
                )],
            )],
        );
        assert_workspace_root_token_error(merged, &errors, "libs/my-lib:test");
    }

    mod merge_project_configuration_into_root_map_spread_syntax {
        use super::*;

        fn root_map(project: &str) -> IndexMap<String, ProjectConfiguration> {
            let project: ProjectConfiguration = typed(project);
            IndexMap::from([(project.root.clone(), project)])
        }

        fn merge_into(root_map: &mut IndexMap<String, ProjectConfiguration>, project: &str) {
            merge_project_configuration_into_root_map(
                root_map,
                typed(project),
                None,
                None,
                false,
                true,
            )
            .unwrap();
        }

        fn build(root_map: &IndexMap<String, ProjectConfiguration>) -> Value {
            json(&root_map["libs/lib-a"].targets.as_ref().unwrap()["build"])
        }

        #[test]
        fn should_spread_arrays_in_target_options_when_merging_projects() {
            let mut root_map = root_map(
                r#"{"root":"libs/lib-a","name":"lib-a","targets":{"build":{"executor":"nx:run-commands","options":{"scripts":["existing-script-1","existing-script-2"]}}}}"#,
            );
            merge_into(
                &mut root_map,
                r#"{"root":"libs/lib-a","name":"lib-a","targets":{"build":{"options":{"scripts":["new-script","..."]}}}}"#,
            );
            assert_eq!(
                get(&build(&root_map), &["options", "scripts"]),
                Some(&value(
                    r#"["new-script","existing-script-1","existing-script-2"]"#
                ))
            );
        }

        #[test]
        fn should_spread_objects_in_target_options_when_merging_projects() {
            let mut root_map = root_map(
                r#"{"root":"libs/lib-a","name":"lib-a","targets":{"build":{"executor":"nx:run-commands","options":{"env":{"EXISTING_VAR":"existing","SHARED_VAR":"existing-shared"}}}}}"#,
            );
            merge_into(
                &mut root_map,
                r#"{"root":"libs/lib-a","name":"lib-a","targets":{"build":{"options":{"env":{"NEW_VAR":"new","...":true,"SHARED_VAR":"new-shared"}}}}}"#,
            );
            assert_eq!(
                get(&build(&root_map), &["options", "env"]),
                Some(&value(
                    r#"{"NEW_VAR":"new","EXISTING_VAR":"existing","SHARED_VAR":"new-shared"}"#
                ))
            );
        }

        #[test]
        fn should_spread_arrays_in_top_level_target_properties_when_merging_projects() {
            let mut root_map = root_map(
                r#"{"root":"libs/lib-a","name":"lib-a","targets":{"build":{"executor":"nx:run-commands","inputs":["default","{projectRoot}/**/*"],"outputs":["{projectRoot}/dist"],"dependsOn":["^build"]}}}"#,
            );
            merge_into(
                &mut root_map,
                r#"{"root":"libs/lib-a","name":"lib-a","targets":{"build":{"inputs":["production","..."],"outputs":["...","{projectRoot}/coverage"],"dependsOn":["prebuild","..."]}}}"#,
            );
            let build = build(&root_map);
            assert_eq!(
                build.get("inputs"),
                Some(&value(r#"["production","default","{projectRoot}/**/*"]"#))
            );
            assert_eq!(
                build.get("outputs"),
                Some(&value(r#"["{projectRoot}/dist","{projectRoot}/coverage"]"#))
            );
            assert_eq!(
                build.get("dependsOn"),
                Some(&value(r#"["prebuild","^build"]"#))
            );
        }

        #[test]
        fn should_spread_arrays_in_configuration_options_when_merging_projects() {
            let mut root_map = root_map(
                r#"{"root":"libs/lib-a","name":"lib-a","targets":{"build":{"executor":"nx:run-commands","configurations":{"prod":{"fileReplacements":[{"replace":"env.ts","with":"env.prod.ts"}]}}}}}"#,
            );
            merge_into(
                &mut root_map,
                r#"{"root":"libs/lib-a","name":"lib-a","targets":{"build":{"configurations":{"prod":{"fileReplacements":[{"replace":"config.ts","with":"config.prod.ts"},"..."]}}}}}"#,
            );
            assert_eq!(
                get(
                    &build(&root_map),
                    &["configurations", "prod", "fileReplacements"]
                ),
                Some(&value(
                    r#"[{"replace":"config.ts","with":"config.prod.ts"},{"replace":"env.ts","with":"env.prod.ts"}]"#
                ))
            );
        }

        #[test]
        fn should_handle_spread_with_source_maps_correctly() {
            let mut root_map = root_map(
                r#"{"root":"libs/lib-a","name":"lib-a","targets":{"build":{"executor":"nx:run-commands","options":{"scripts":["base-script"]}}}}"#,
            );
            let base = si("base", "base-plugin");
            let mut lib_a = SourceMap::new();
            for key in [
                "targets.build",
                "targets.build.options",
                "targets.build.options.scripts",
            ] {
                lib_a.insert(key.into(), base.clone());
            }
            let mut source_maps = ConfigurationSourceMaps::new();
            source_maps.insert("libs/lib-a".into(), lib_a);
            let new = si("new", "new-plugin");

            merge_project_configuration_into_root_map(
                &mut root_map,
                typed(
                    r#"{"root":"libs/lib-a","name":"lib-a","targets":{"build":{"options":{"scripts":["new-script","..."]}}}}"#,
                ),
                Some(&mut source_maps),
                Some(&new),
                false,
                true,
            )
            .unwrap();

            assert_eq!(
                get(&build(&root_map), &["options", "scripts"]),
                Some(&value(r#"["new-script","base-script"]"#))
            );
            let sm = &source_maps["libs/lib-a"];
            assert_eq!(sm["targets.build.options.scripts"], new);
            assert_eq!(sm["targets.build.options.scripts.0"], new);
            assert_eq!(sm["targets.build.options.scripts.1"], base);
        }
    }

    mod two_phase_spread_project_json_spread_includes_target_defaults {
        use super::*;

        const PROJECT_JSON: &str = "libs/my-lib/project.json";

        fn specified_plugin(targets: &str) -> Vec<CreateNodesResultEntry> {
            plugin_results(
                "specified-plugin",
                &[(
                    PROJECT_JSON,
                    &format!(r#"{{"projects":{{"libs/my-lib":{{"targets":{targets}}}}}}}"#),
                )],
            )
        }

        fn default_plugin(targets: &str) -> Vec<CreateNodesResultEntry> {
            plugin_results(
                "default-plugin",
                &[(
                    PROJECT_JSON,
                    &format!(
                        r#"{{"projects":{{"libs/my-lib":{{"name":"my-lib","targets":{targets}}}}}}}"#
                    ),
                )],
            )
        }

        fn projects(
            nx_json: &str,
            specified: Vec<Vec<CreateNodesResultEntry>>,
            default: Vec<Vec<CreateNodesResultEntry>>,
        ) -> IndexMap<String, ProjectConfiguration> {
            let root = workspace();
            let (merged, errors) = create(root.path(), nx_json, specified, default);
            assert!(errors.is_empty(), "{errors:?}");
            merged.unwrap().projects
        }

        fn my_lib_target(projects: &IndexMap<String, ProjectConfiguration>, name: &str) -> Value {
            json(&projects["libs/my-lib"].targets.as_ref().unwrap()[name])
        }

        const INFERRED_BUILD: &str = r#"{"build":{"executor":"nx:run-commands","inputs":["inferred"],"options":{"command":"echo build"}}}"#;

        #[test]
        fn case_c_spread_in_project_json_target_includes_target_defaults_specified_plus_defaults() {
            let projects = projects(
                r#"{"targetDefaults":{"build":{"inputs":["default"]}}}"#,
                vec![specified_plugin(INFERRED_BUILD)],
                vec![default_plugin(r#"{"build":{"inputs":["explicit","..."]}}"#)],
            );
            assert_eq!(
                my_lib_target(&projects, "build").get("inputs"),
                Some(&value(r#"["explicit","default"]"#))
            );
        }

        #[test]
        fn case_b_spread_in_project_json_only_target_includes_target_defaults() {
            let projects = projects(
                r#"{"targetDefaults":{"deploy":{"inputs":["default"]}}}"#,
                vec![],
                vec![default_plugin(
                    r#"{"deploy":{"executor":"nx:run-commands","inputs":["explicit","..."],"options":{"command":"echo deploy"}}}"#,
                )],
            );
            assert_eq!(
                my_lib_target(&projects, "deploy").get("inputs"),
                Some(&value(r#"["explicit","default"]"#))
            );
        }

        #[test]
        fn case_c_without_spread_project_json_fully_replaces_existing_behavior() {
            let projects = projects(
                r#"{"targetDefaults":{"build":{"inputs":["default"]}}}"#,
                vec![specified_plugin(INFERRED_BUILD)],
                vec![default_plugin(r#"{"build":{"inputs":["explicit"]}}"#)],
            );
            assert_eq!(
                my_lib_target(&projects, "build").get("inputs"),
                Some(&value(r#"["explicit"]"#))
            );
        }

        #[test]
        fn case_a_target_defaults_override_specified_plugin_no_project_json_target() {
            let projects = projects(
                r#"{"targetDefaults":{"build":{"inputs":["default"]}}}"#,
                vec![specified_plugin(INFERRED_BUILD)],
                vec![default_plugin("{}")],
            );
            assert_eq!(
                my_lib_target(&projects, "build").get("inputs"),
                Some(&value(r#"["default"]"#))
            );
        }

        #[test]
        fn case_a_target_defaults_with_spread_include_specified_plugin_values() {
            let projects = projects(
                r#"{"targetDefaults":{"build":{"inputs":["default","..."]}}}"#,
                vec![specified_plugin(INFERRED_BUILD)],
                vec![default_plugin("{}")],
            );
            assert_eq!(
                my_lib_target(&projects, "build").get("inputs"),
                Some(&value(r#"["default","inferred"]"#))
            );
        }

        #[test]
        fn case_b_without_spread_project_json_fully_replaces_target_defaults() {
            let projects = projects(
                r#"{"targetDefaults":{"deploy":{"inputs":["default"]}}}"#,
                vec![],
                vec![default_plugin(
                    r#"{"deploy":{"executor":"nx:run-commands","inputs":["explicit"],"options":{"command":"echo deploy"}}}"#,
                )],
            );
            assert_eq!(
                my_lib_target(&projects, "deploy").get("inputs"),
                Some(&value(r#"["explicit"]"#))
            );
        }

        #[test]
        fn full_three_layer_spread_chain() {
            let projects = projects(
                r#"{"targetDefaults":{"build":{"options":{"assets":["default","..."]}}}}"#,
                vec![specified_plugin(
                    r#"{"build":{"executor":"nx:run-commands","options":{"command":"echo build","assets":["inferred"]}}}"#,
                )],
                vec![default_plugin(
                    r#"{"build":{"options":{"assets":["explicit","..."]}}}"#,
                )],
            );
            assert_eq!(
                get(&my_lib_target(&projects, "build"), &["options", "assets"]),
                Some(&value(r#"["explicit","default","inferred"]"#))
            );
        }

        #[test]
        fn spread_in_project_json_options_includes_target_default_options() {
            let projects = projects(
                r#"{"targetDefaults":{"build":{"options":{"env":{"DEFAULT":"true","...":true}}}}}"#,
                vec![specified_plugin(
                    r#"{"build":{"executor":"nx:run-commands","options":{"command":"echo build","env":{"SPECIFIED":"true"}}}}"#,
                )],
                vec![default_plugin(
                    r#"{"build":{"options":{"env":{"PROJECT":"true","...":true}}}}"#,
                )],
            );
            assert_eq!(
                get(&my_lib_target(&projects, "build"), &["options", "env"]),
                Some(&value(
                    r#"{"PROJECT":"true","DEFAULT":"true","SPECIFIED":"true"}"#
                ))
            );
        }

        #[test]
        fn case_d_target_defaults_apply_once_when_target_is_in_default_plugin_results() {
            let projects = projects(
                r#"{"targetDefaults":{"build":{"inputs":["from-defaults","..."]}}}"#,
                vec![specified_plugin(
                    r#"{"build":{"executor":"nx:run-commands","inputs":["from-specified"],"options":{"command":"echo build"}}}"#,
                )],
                vec![default_plugin(
                    r#"{"build":{"inputs":["from-default","..."]}}"#,
                )],
            );
            assert_eq!(
                my_lib_target(&projects, "build").get("inputs"),
                Some(&value(
                    r#"["from-default","from-defaults","from-specified"]"#
                ))
            );
        }

        #[test]
        fn case_e_target_defaults_provide_cache_depends_on_when_default_plugin_has_executor_but_no_cache()
         {
            let projects = projects(
                r#"{"targetDefaults":{"@nx/esbuild:esbuild":{"cache":true,"dependsOn":["^build"],"inputs":["production","^production"]}}}"#,
                vec![],
                vec![default_plugin(
                    r#"{"build":{"executor":"@nx/esbuild:esbuild","outputs":["{options.outputPath}"],"options":{"outputPath":"dist"}}}"#,
                )],
            );
            let build = my_lib_target(&projects, "build");
            assert_eq!(
                build.get("executor"),
                Some(&value(r#""@nx/esbuild:esbuild""#))
            );
            assert_eq!(build.get("cache"), Some(&Value::Bool(true)));
            assert_eq!(build.get("dependsOn"), Some(&value(r#"["^build"]"#)));
            assert_eq!(
                build.get("inputs"),
                Some(&value(r#"["production","^production"]"#))
            );
            assert_eq!(
                build.get("outputs"),
                Some(&value(r#"["{options.outputPath}"]"#))
            );
            assert_eq!(
                build.get("options"),
                Some(&value(r#"{"outputPath":"dist"}"#))
            );
        }
    }
}

/// target-normalization.spec.ts: ultracache validation through the real merge pipeline.
mod ultracache_validation_through_the_real_merge_pipeline {
    use super::*;

    fn results_for(ultracache: &str) -> Vec<Vec<CreateNodesResultEntry>> {
        results(&format!(
            r#"[[["nx/core/project-json","libs/a/ui/project.json",{{"projects":{{"libs/a/ui":{{"name":"a-ui","root":"libs/a/ui","targets":{{"build":{{"executor":"nx:run-commands","ultracache":{ultracache}}}}}}}}}}}]]]"#
        ))
    }

    /// The TS collects `ultracache: false` as a configuration error. The typed
    /// model cannot read that project, so the merge reports it for its file
    /// and keeps going.
    #[test]
    fn collects_ultracache_false_authored_on_a_project_instead_of_throwing() {
        let (merged, errors) = run(
            &results_for("false"),
            &[],
            &NxJsonConfiguration::default(),
            "/root",
        );
        assert!(merged.is_ok());
        assert!(matches!(
            errors.as_slice(),
            [ConfigurationError::MergeNodes { file, cause, .. }]
                if file == "libs/a/ui/project.json" && cause.name == "TypeError"
        ));
    }

    #[test]
    fn accepts_a_well_formed_ultracache_authored_on_a_project() {
        let root = tempfile::tempdir().unwrap();
        let (merged, errors) = run(
            &results_for(r#"{"mode":"off","ignoreReads":["tmp/**"]}"#),
            &[],
            &typed("{}"),
            root.path().to_str().unwrap(),
        );

        assert!(merged.is_ok());
        assert!(errors.is_empty(), "{errors:?}");
    }
}
