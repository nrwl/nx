//! The hasher's project graph, built from the graph the daemon sent so the
//! native client's graph is not copied back from JS. Mirrors
//! `toRustProjectGraph` in `native/transform-objects.ts`.

use napi::Either;
use napi::bindgen_prelude::Either9;
use std::collections::HashMap;

use crate::native::ipc::value::DaemonValue;
use crate::native::project_graph::hashing::{ExternalNode, HashingProjectGraph, Project, Target};
use crate::native::types::{
    DepsOutputsInput, EnvironmentInput, ExternalDependenciesInput, FileSetInput, InputsInput,
    JsInputs, JsonInput, RuntimeInput, WorkingDirectoryInput,
};

type Result<T> = std::result::Result<T, String>;

/// `executor_projects` names the workspace project each local `@nx/*`
/// executor package loads from, which only the TS side can resolve.
pub fn hashing_graph(
    graph: &DaemonValue,
    executor_projects: &HashMap<String, String>,
) -> Result<HashingProjectGraph> {
    let empty = Default::default();
    let all_dependencies = graph
        .get("dependencies")
        .and_then(DaemonValue::as_object)
        .unwrap_or(&empty);
    let mut dependencies = HashMap::new();
    let mut add_dependencies = |name: &str| {
        if let Some(edges) = all_dependencies.get(name).and_then(DaemonValue::as_array) {
            dependencies.insert(
                name.to_owned(),
                edges
                    .iter()
                    .filter_map(|edge| edge.get("target")?.as_str().map(str::to_owned))
                    .collect(),
            );
        }
    };

    let mut nodes = HashMap::new();
    for (name, node) in graph
        .get("nodes")
        .and_then(DaemonValue::as_object)
        .unwrap_or(&empty)
    {
        nodes.insert(
            name.clone(),
            project(node.get("data").unwrap_or(node), executor_projects)?,
        );
        add_dependencies(name);
    }
    let mut external_nodes = HashMap::new();
    for (name, node) in graph
        .get("externalNodes")
        .and_then(DaemonValue::as_object)
        .unwrap_or(&empty)
    {
        let data = node.get("data");
        external_nodes.insert(
            name.clone(),
            ExternalNode {
                r#type: string(node.get("type")),
                package_name: string(data.and_then(|d| d.get("packageName"))),
                version: string(data.and_then(|d| d.get("version"))).unwrap_or_default(),
                hash: string(data.and_then(|d| d.get("hash"))),
            },
        );
        add_dependencies(name);
    }
    Ok(HashingProjectGraph {
        nodes,
        dependencies,
        external_nodes,
    })
}

fn project(data: &DaemonValue, executor_projects: &HashMap<String, String>) -> Result<Project> {
    let mut targets = HashMap::new();
    for (name, config) in data
        .get("targets")
        .and_then(DaemonValue::as_object)
        .into_iter()
        .flatten()
    {
        targets.insert(name.clone(), target(config, executor_projects)?);
    }
    let named_inputs = match data.get("namedInputs").and_then(DaemonValue::as_object) {
        Some(named) => Some(
            named
                .iter()
                .map(|(name, inputs)| Ok((name.clone(), input_list(inputs)?)))
                .collect::<Result<_>>()?,
        ),
        None => None,
    };
    Ok(Project {
        root: string(data.get("root")).unwrap_or_default(),
        named_inputs,
        tags: strings(data.get("tags")),
        targets,
        target_groups: string_arrays(data.get("metadata").and_then(|m| m.get("targetGroups"))),
    })
}

fn target(config: &DaemonValue, executor_projects: &HashMap<String, String>) -> Result<Target> {
    let executor = string(config.get("executor"));
    let script = config
        .get("metadata")
        .and_then(|m| m.get("scriptContent"))
        .and_then(DaemonValue::as_str)
        .filter(|script| !script.is_empty());
    let options = match (executor.as_deref(), config.get("options"), script) {
        (Some("nx:run-script"), options, Some(script)) => Some(DaemonValue::Array(vec![
            options.cloned().unwrap_or_default(),
            DaemonValue::String(script.to_owned()),
        ])),
        (_, options, _) => options.cloned(),
    };
    Ok(Target {
        executor_project: executor.as_deref().and_then(|executor| {
            let local = executor.starts_with("@nx/") || executor.starts_with("@nrwl/");
            let package = executor.split(':').next()?;
            executor_projects.get(package).filter(|_| local).cloned()
        }),
        executor,
        inputs: config.get("inputs").map(input_list).transpose()?,
        outputs: strings(config.get("outputs")),
        options: options.as_ref().map(json).transpose()?,
        configurations: config.get("configurations").map(json).transpose()?,
        default_configuration: string(config.get("defaultConfiguration")),
        parallelism: config.get("parallelism").and_then(DaemonValue::as_bool),
        ready_when: match config.get("continuous") {
            Some(DaemonValue::Bool(true)) => known_ready_when_keys(config.get("readyWhen"))?,
            _ => None,
        },
        non_atomized_target: string(
            config
                .get("metadata")
                .and_then(|m| m.get("nonAtomizedTarget")),
        ),
    })
}

const READY_WHEN_KEYS: [&str; 8] = [
    "url",
    "port",
    "host",
    "command",
    "logMatches",
    "signal",
    "timeout",
    "interval",
];

/// `knownReadyWhenKeys`; napi reads null as absent, so null is `None` here too
fn known_ready_when_keys(ready_when: Option<&DaemonValue>) -> Result<Option<serde_json::Value>> {
    let Some(config) = ready_when.and_then(DaemonValue::as_object) else {
        return Ok(None);
    };
    let mut known = serde_json::Map::new();
    for key in READY_WHEN_KEYS {
        match config.get(key) {
            None => {}
            Some(value) if key == "host" && value.as_str().is_none() => {}
            Some(value) => {
                let value = serde_json::to_value(value).map_err(|e| e.to_string())?;
                known.insert(key.to_owned(), value);
            }
        }
    }
    Ok(Some(serde_json::Value::Object(known)))
}

/// `stringArrays`: a malformed group is dropped, not failed on
fn string_arrays(groups: Option<&DaemonValue>) -> Option<Vec<Vec<String>>> {
    // `Object.values` reads an array's items too
    let groups: Vec<&DaemonValue> = match groups? {
        DaemonValue::Object(map) => map.values().collect(),
        DaemonValue::Array(items) => items.iter().collect(),
        _ => return None,
    };
    Some(
        groups
            .into_iter()
            .filter_map(DaemonValue::as_array)
            .map(|group| {
                group
                    .iter()
                    .filter_map(|t| t.as_str().map(str::to_owned))
                    .collect()
            })
            .collect(),
    )
}

/// JSON text for the hasher. Some numbers are spelled differently from
/// `JSON.stringify`, which writes `0.000001` where this writes `1e-6`.
fn json(value: &DaemonValue) -> Result<String> {
    serde_json::to_string(value).map_err(|e| e.to_string())
}

fn string(value: Option<&DaemonValue>) -> Option<String> {
    value?.as_str().map(str::to_owned)
}

fn strings(value: Option<&DaemonValue>) -> Option<Vec<String>> {
    Some(
        value?
            .as_array()?
            .iter()
            .filter_map(|item| item.as_str().map(str::to_owned))
            .collect(),
    )
}

fn input_list(inputs: &DaemonValue) -> Result<Vec<JsInputs>> {
    inputs
        .as_array()
        .ok_or("inputs must be an array")?
        .iter()
        .map(input)
        .collect()
}

/// The variant napi would pick: the first whose required field is present.
fn input(input: &DaemonValue) -> Result<JsInputs> {
    if let Some(s) = input.as_str() {
        return Ok(Either9::B(s.to_owned()));
    }
    let field = |name| string(input.get(name));
    let flag = |name| input.get(name).and_then(DaemonValue::as_bool);
    if let Some(input_name) = field("input") {
        let projects = match input.get("projects") {
            Some(DaemonValue::String(project)) => Some(Either::A(project.clone())),
            projects => strings(projects).map(Either::B),
        };
        return Ok(Either9::A(InputsInput {
            input: input_name,
            dependencies: flag("dependencies"),
            projects,
            always: flag("always"),
        }));
    }
    if let Some(fileset) = field("fileset") {
        return Ok(Either9::C(FileSetInput {
            fileset,
            dependencies: flag("dependencies"),
            include_ignored: flag("includeIgnored"),
            always: flag("always"),
        }));
    }
    if let Some(runtime) = field("runtime") {
        return Ok(Either9::D(RuntimeInput { runtime }));
    }
    if let Some(env) = field("env") {
        return Ok(Either9::E(EnvironmentInput { env }));
    }
    if let Some(external_dependencies) = strings(input.get("externalDependencies")) {
        return Ok(Either9::F(ExternalDependenciesInput {
            external_dependencies,
        }));
    }
    if let Some(dependent_tasks_output_files) = field("dependentTasksOutputFiles") {
        return Ok(Either9::G(DepsOutputsInput {
            dependent_tasks_output_files,
            transitive: flag("transitive"),
        }));
    }
    if let Some(working_directory) = field("workingDirectory") {
        return Ok(Either9::H(WorkingDirectoryInput { working_directory }));
    }
    if let Some(json) = field("json") {
        return Ok(Either9::I(JsonInput {
            json,
            fields: strings(input.get("fields")),
            exclude_fields: strings(input.get("excludeFields")),
            always: flag("always"),
        }));
    }
    Err(format!(
        "Unrecognized input {}",
        serde_json::to_string(input).unwrap_or_default()
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn value(json: &str) -> DaemonValue {
        serde_json::from_str(json).unwrap()
    }

    #[test]
    fn keeps_what_the_hasher_reads() {
        let graph = value(
            r#"{
              "nodes": {
                "app": {
                  "name": "app",
                  "type": "app",
                  "data": {
                    "root": "apps/app",
                    "tags": ["web"],
                    "namedInputs": { "prod": ["default", { "fileset": "{projectRoot}/**", "includeIgnored": true }] },
                    "targets": {
                      "build": {
                        "executor": "@nx/js:tsc",
                        "inputs": ["prod", "^prod", { "env": "CI" }],
                        "outputs": ["{projectRoot}/dist"],
                        "options": { "main": "a.ts", "n": 1 },
                        "configurations": { "prod": {} },
                        "parallelism": false
                      },
                      "lint": {
                        "executor": "nx:run-script",
                        "options": { "script": "lint" },
                        "metadata": { "scriptContent": "eslint ." }
                      }
                    }
                  }
                }
              },
              "externalNodes": {
                "npm:react": { "type": "npm", "name": "npm:react", "data": { "version": "19.0.0", "packageName": "react" } }
              },
              "dependencies": {
                "app": [{ "source": "app", "target": "npm:react", "type": "static" }],
                "npm:react": []
              }
            }"#,
        );
        let executors = HashMap::from([("@nx/js".to_owned(), "js".to_owned())]);

        let graph = hashing_graph(&graph, &executors).unwrap();

        let app = &graph.nodes["app"];
        assert_eq!(app.root, "apps/app");
        assert_eq!(app.tags.as_deref(), Some(&["web".to_owned()][..]));
        let prod = &app.named_inputs.as_ref().unwrap()["prod"];
        assert!(matches!(&prod[0], Either9::B(s) if s == "default"));
        assert!(matches!(&prod[1], Either9::C(f) if f.include_ignored == Some(true)));

        let build = &app.targets["build"];
        assert_eq!(build.executor_project.as_deref(), Some("js"));
        assert_eq!(build.options.as_deref(), Some(r#"{"main":"a.ts","n":1}"#));
        assert_eq!(build.configurations.as_deref(), Some(r#"{"prod":{}}"#));
        assert_eq!(build.parallelism, Some(false));
        assert!(matches!(&build.inputs.as_ref().unwrap()[2], Either9::E(e) if e.env == "CI"));

        let lint = &graph.nodes["app"].targets["lint"];
        assert_eq!(
            lint.options.as_deref(),
            Some(r#"[{"script":"lint"},"eslint ."]"#)
        );
        assert_eq!(lint.executor_project, None);

        assert_eq!(graph.dependencies["app"], vec!["npm:react".to_owned()]);
        assert_eq!(graph.external_nodes["npm:react"].version, "19.0.0");
        assert_eq!(
            graph.external_nodes["npm:react"].package_name.as_deref(),
            Some("react")
        );
    }
}
