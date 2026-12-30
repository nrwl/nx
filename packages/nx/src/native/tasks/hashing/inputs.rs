use crate::native::config::project::{InputEntries, InputEntry};
use crate::native::project_graph::hashing::{HashingProjectGraph, Project};
use crate::native::tasks::types::Task;
use crate::native::types::{Input, NxJson};
use std::collections::HashMap;

#[derive(Debug)]
pub(super) struct SplitInputs<'a> {
    pub deps_inputs: Vec<Input<'a>>,
    pub project_inputs: Vec<Input<'a>>,
    pub self_inputs: Vec<Input<'a>>,
    pub deps_outputs: Vec<Input<'a>>,
}

pub(super) fn get_inputs<'a>(
    task: &'a Task,
    project_graph: &'a HashingProjectGraph,
    nx_json: &'a NxJson,
) -> anyhow::Result<SplitInputs<'a>> {
    let project_node = project_graph
        .nodes
        .get(&task.target.project)
        .ok_or(anyhow::format_err!(
            "Project {} not found in the project graph",
            task.target.project
        ))?;

    let target_data = project_node
        .targets
        .get(&task.target.target)
        .ok_or(anyhow::format_err!(
            "Project \"{}\" does not have a target \"{}\"",
            task.target.project,
            task.target.target
        ))?;

    let named_inputs = get_named_inputs(nx_json, project_node);
    let inputs: Option<Vec<Input>> = target_data
        .inputs
        .as_ref()
        .map(|i| i.iter().map(|v| v.into()).collect());

    split_inputs_into_self_and_deps(inputs, named_inputs)
}

/// The self and dependency halves of a propagated group, or `None` when the
/// group holds anything but `dependencies: true` filesets — those are the
/// only inputs that resolve against a dependency as one unit, which is what
/// lets a negation filter the positives beside it rather than alone.
///
/// An empty slice yields empty halves rather than `None`, and both callers
/// treat that the same way they treat `None` today. Do not "fix" it to return
/// `None`: the two callers read `None` differently — `memoized_dep_subtree`
/// takes it as a settled empty subtree (`needs_legacy: false`), while the
/// local-inputs memo takes it as a shape it cannot cache (`needs_legacy:
/// true`). Changing the return value would move one of them.
pub(super) fn get_inputs_for_dependency_group<'a>(
    project: &'a Project,
    nx_json: &'a NxJson,
    named_inputs: &[Input<'a>],
) -> anyhow::Result<Option<SplitInputs<'a>>> {
    if let [named_input] = named_inputs {
        return get_inputs_for_dependency(project, nx_json, named_input);
    }

    let mut self_inputs = Vec::with_capacity(named_inputs.len());
    let mut deps_inputs = Vec::with_capacity(named_inputs.len());
    for named_input in named_inputs {
        let Input::FileSet {
            fileset,
            dependencies: true,
            include_ignored,
            ..
        } = named_input
        else {
            return Ok(None);
        };
        self_inputs.push(Input::FileSet {
            fileset: *fileset,
            dependencies: false,
            include_ignored: *include_ignored,
            always: false,
        });
        deps_inputs.push(Input::FileSet {
            fileset: *fileset,
            dependencies: true,
            include_ignored: *include_ignored,
            always: false,
        });
    }

    Ok(Some(SplitInputs {
        deps_outputs: vec![],
        deps_inputs,
        self_inputs,
        project_inputs: vec![],
    }))
}

pub(super) fn get_inputs_for_dependency<'a>(
    project: &'a Project,
    nx_json: &'a NxJson,
    named_input: &Input<'a>,
) -> anyhow::Result<Option<SplitInputs<'a>>> {
    match named_input {
        Input::Inputs { input, .. } => {
            let inputs = get_named_inputs(nx_json, project);
            let (self_inputs, deps_outputs): (Vec<Input>, Vec<Input>) =
                expand_named_input(input, &inputs)?
                    .into_iter()
                    .partition(|i| !(matches!(i, Input::DepsOutputs { .. })));
            let deps_inputs = vec![Input::Inputs {
                input: *input,
                dependencies: true,
                always: false,
            }];

            Ok(Some(SplitInputs {
                deps_outputs,
                deps_inputs,
                self_inputs,
                project_inputs: vec![],
            }))
        }
        Input::FileSet {
            fileset,
            dependencies: true,
            include_ignored,
            ..
        } => {
            // For dependency filesets, we apply the same fileset to the dependency
            // and continue recursively with the same pattern
            let self_inputs = vec![Input::FileSet {
                fileset: *fileset,
                dependencies: false,
                include_ignored: *include_ignored,
                always: false,
            }];
            let deps_inputs = vec![Input::FileSet {
                fileset: *fileset,
                dependencies: true,
                include_ignored: *include_ignored,
                always: false,
            }];

            Ok(Some(SplitInputs {
                deps_outputs: vec![],
                deps_inputs,
                self_inputs,
                project_inputs: vec![],
            }))
        }
        _ => Ok(None),
    }
}

fn split_inputs_into_self_and_deps<'a>(
    inputs: Option<Vec<Input<'a>>>,
    named_inputs: NamedInputs<'a>,
) -> anyhow::Result<SplitInputs<'a>> {
    let inputs = inputs.unwrap_or_else(|| {
        vec![
            Input::FileSet {
                fileset: "{projectRoot}/**/*",
                dependencies: false,
                include_ignored: false,
                always: false,
            },
            Input::Inputs {
                input: "default",
                dependencies: true,
                always: false,
            },
        ]
    });

    let (deps_inputs, self_inputs, project_inputs) = inputs.into_iter().fold(
        (
            // deps_inputs
            Vec::new(),
            // self_inputs,
            Vec::new(),
            // project_inputs
            Vec::new(),
        ),
        |mut acc, input| {
            match input {
                Input::Inputs {
                    dependencies: true, ..
                } => acc.0.push(input),
                Input::FileSet {
                    dependencies: true, ..
                } => acc.0.push(input),
                Input::Inputs {
                    dependencies: false,
                    ..
                }
                | Input::String(_)
                | Input::FileSet {
                    dependencies: false,
                    ..
                }
                | Input::Runtime(_)
                | Input::Environment(_)
                | Input::DepsOutputs { .. }
                | Input::ExternalDependency(_)
                | Input::WorkingDirectory(_)
                | Input::ProjectsOnly
                | Input::Json { .. } => {
                    acc.1.push(input);
                }
                Input::Projects { .. } => {
                    acc.2.push(input);
                }
            }

            acc
        },
    );

    let expanded_inputs = expand_single_project_inputs(self_inputs, &named_inputs)?;

    let (self_inputs, deps_outputs): (Vec<_>, Vec<_>) = expanded_inputs
        .into_iter()
        .partition(|i| !(matches!(i, Input::DepsOutputs { .. })));

    Ok(SplitInputs {
        deps_inputs,
        project_inputs,
        self_inputs,
        deps_outputs,
    })
}

pub(super) fn expand_single_project_inputs<'a>(
    inputs: impl IntoIterator<Item = Input<'a>>,
    named_inputs: &NamedInputs<'a>,
) -> anyhow::Result<Vec<Input<'a>>> {
    let mut expanded = vec![];

    for i in inputs {
        match i {
            Input::String(s) => {
                if s.starts_with('^') {
                    anyhow::bail!("namedInputs definitions cannot start with ^");
                }

                if named_inputs.contains(s) {
                    expanded.extend(expand_named_input(s, named_inputs)?);
                } else {
                    validate_file_set(s)?;
                    expanded.push(Input::FileSet {
                        fileset: s,
                        dependencies: false,
                        include_ignored: false,
                        always: false,
                    });
                }
            }
            Input::Inputs {
                input,
                dependencies: false,
                always,
            } => {
                let inputs = expand_named_input(input, named_inputs)?;
                if always {
                    expanded.extend(inputs.into_iter().map(Input::into_always));
                } else {
                    expanded.extend(inputs);
                }
            }
            Input::FileSet {
                fileset,
                dependencies: false,
                include_ignored,
                always,
            } => {
                validate_file_set(fileset)?;
                expanded.push(Input::FileSet {
                    fileset,
                    dependencies: false,
                    include_ignored,
                    always,
                });
            }
            Input::Runtime(runtime) => expanded.push(Input::Runtime(runtime)),
            Input::Environment(env) => expanded.push(Input::Environment(env)),
            Input::ExternalDependency(external) => {
                expanded.push(Input::ExternalDependency(external))
            }
            Input::DepsOutputs {
                transitive,
                dependent_tasks_output_files,
            } => expanded.push(Input::DepsOutputs {
                transitive,
                dependent_tasks_output_files,
            }),
            Input::WorkingDirectory(mode) => expanded.push(Input::WorkingDirectory(mode)),
            Input::Json {
                json,
                fields,
                exclude_fields,
                always,
            } => {
                validate_file_set(json)?;
                expanded.push(Input::Json {
                    json,
                    fields,
                    exclude_fields,
                    always,
                });
            }
            Input::Projects { .. }
            | Input::ProjectsOnly
            | Input::Inputs {
                dependencies: true, ..
            }
            | Input::FileSet {
                dependencies: true, ..
            } => {
                anyhow::bail!(
                    "namedInputs definitions can only refer to other namedInputs definitions within the same project."
                );
            }
        }
    }

    Ok(expanded)
}

fn validate_file_set(s: &str) -> anyhow::Result<()> {
    if !s.starts_with("{projectRoot}")
        && !s.starts_with("!{projectRoot}")
        && !s.starts_with("{workspaceRoot}")
        && !s.starts_with("!{workspaceRoot}")
    {
        anyhow::bail!(
            r#""{file_set}" is an invalid fileset.
All filesets have to start with either {workspaceRoot} or {projectRoot}.
For instance: "!{projectRoot}/**/*.spec.ts" or "{workspaceRoot}/package.json".
If "{file_set}" is a named input, make sure it is defined in nx.json.
"#,
            file_set = s,
            projectRoot = "{projectRoot}",
            workspaceRoot = "{workspaceRoot}",
        );
    } else {
        Ok(())
    }
}

pub(super) fn expand_named_input<'a>(
    input: &str,
    named_inputs: &NamedInputs<'a>,
) -> anyhow::Result<Vec<Input<'a>>> {
    match named_inputs.resolve(input) {
        Some(NamedInput::Configured(inputs)) => {
            expand_single_project_inputs(inputs.iter().map(Input::from), named_inputs)
        }
        Some(NamedInput::BuiltInDefault) => Ok(vec![Input::FileSet {
            fileset: "{projectRoot}/**/*",
            dependencies: false,
            include_ignored: false,
            always: false,
        }]),
        None => anyhow::bail!("Input '{}' is not defined", input),
    }
}

/// The definition a name resolves to, so the built-in `default` fallback is
/// expressed in one place rather than re-tested at each call site.
enum NamedInput<'a> {
    Configured(&'a [InputEntry]),
    BuiltInDefault,
}

/// Look up only the requested definition, borrowing the immutable maps instead
/// of rebuilding and parsing every named input on each dependency visit.
/// An explicitly empty definition overrides both workspace and built-in values.
pub(super) struct NamedInputs<'a> {
    workspace: Option<&'a HashMap<String, InputEntries>>,
    project: Option<&'a HashMap<String, InputEntries>>,
}

impl<'a> NamedInputs<'a> {
    fn resolve(&self, name: &str) -> Option<NamedInput<'a>> {
        let configured = self
            .project
            .and_then(|inputs| inputs.get(name))
            .or_else(|| self.workspace.and_then(|inputs| inputs.get(name)));
        match configured {
            Some(inputs) => Some(NamedInput::Configured(inputs)),
            None if name == "default" => Some(NamedInput::BuiltInDefault),
            None => None,
        }
    }

    fn contains(&self, name: &str) -> bool {
        self.resolve(name).is_some()
    }
}

pub(super) fn get_named_inputs<'a>(nx_json: &'a NxJson, project: &'a Project) -> NamedInputs<'a> {
    NamedInputs {
        workspace: nx_json.named_inputs.as_ref(),
        project: project.named_inputs.as_ref(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn strings(values: &[&str]) -> InputEntries {
        values
            .iter()
            .map(|v| InputEntry::Named(v.to_string()))
            .collect()
    }

    #[test]
    fn nested_definitions_use_project_overrides_and_keep_order() {
        let nx_json = NxJson {
            named_inputs: Some(HashMap::from([
                (
                    "default".into(),
                    strings(&["shared", "{workspaceRoot}/nx.json"]),
                ),
                ("shared".into(), strings(&["{projectRoot}/workspace.ts"])),
                ("unused".into(), strings(&["^invalid"])),
            ])),
            max_cache_size: None,
        };
        let project = Project {
            named_inputs: Some(HashMap::from([(
                "shared".into(),
                strings(&["{projectRoot}/project.ts", "!{projectRoot}/spec.ts"]),
            )])),
            ..Default::default()
        };
        let inputs = expand_named_input("default", &get_named_inputs(&nx_json, &project)).unwrap();
        let files: Vec<_> = inputs
            .iter()
            .map(|input| match input {
                Input::FileSet {
                    fileset,
                    dependencies: false,
                    ..
                } => *fileset,
                other => panic!("Unexpected input {other:?}"),
            })
            .collect();
        assert_eq!(
            files,
            [
                "{projectRoot}/project.ts",
                "!{projectRoot}/spec.ts",
                "{workspaceRoot}/nx.json"
            ]
        );
    }

    #[test]
    fn default_fallback_and_explicit_empty_overrides_are_distinct() {
        let mut nx_json = NxJson {
            named_inputs: None,
            max_cache_size: None,
        };
        let mut project = Project::default();
        assert!(matches!(
            expand_named_input("default", &get_named_inputs(&nx_json, &project))
                .unwrap()
                .as_slice(),
            [Input::FileSet {
                fileset: "{projectRoot}/**/*",
                dependencies: false,
                include_ignored: false,
                always: false,
            }]
        ));
        nx_json.named_inputs = Some(HashMap::from([("default".into(), vec![].into())]));
        assert!(
            expand_named_input("default", &get_named_inputs(&nx_json, &project))
                .unwrap()
                .is_empty()
        );
        nx_json.named_inputs = Some(HashMap::from([(
            "default".into(),
            strings(&["{workspaceRoot}/file"]),
        )]));
        project.named_inputs = Some(HashMap::from([("default".into(), vec![].into())]));
        assert!(
            expand_named_input("default", &get_named_inputs(&nx_json, &project))
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn missing_and_invalid_definitions_keep_their_errors() {
        let nx_json = NxJson {
            named_inputs: Some(HashMap::from([
                ("dependency".into(), strings(&["^default"])),
                ("bad-file".into(), strings(&["src/file.ts"])),
            ])),
            max_cache_size: None,
        };
        let project = Project::default();
        let named = get_named_inputs(&nx_json, &project);
        assert_eq!(
            expand_named_input("missing", &named)
                .unwrap_err()
                .to_string(),
            "Input 'missing' is not defined"
        );
        assert_eq!(
            expand_named_input("dependency", &named)
                .unwrap_err()
                .to_string(),
            "namedInputs definitions can only refer to other namedInputs definitions within the same project."
        );
        assert!(
            expand_named_input("bad-file", &named)
                .unwrap_err()
                .to_string()
                .starts_with("\"src/file.ts\" is an invalid fileset.")
        );
    }

    #[test]
    fn rejects_an_input_object_with_projects_and_no_input() {
        let entry: InputEntry = serde_json::from_str(r#"{"projects":["app"]}"#).unwrap();
        let nx_json = NxJson {
            named_inputs: None,
            max_cache_size: None,
        };
        let project = Project::default();
        let named = get_named_inputs(&nx_json, &project);
        let error = expand_single_project_inputs([Input::from(&entry)], &named).unwrap_err();
        assert_eq!(
            error.to_string(),
            "namedInputs definitions can only refer to other namedInputs definitions within the same project."
        );
    }
}
