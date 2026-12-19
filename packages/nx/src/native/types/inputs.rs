pub struct InputsInput {
    pub input: String,
    pub dependencies: Option<bool>,
    pub projects: Option<Vec<String>>,
    pub always: Option<bool>,
}

pub struct FileSetInput {
    pub fileset: String,
    pub dependencies: Option<bool>,
    pub include_ignored: Option<bool>,
    pub always: Option<bool>,
}

pub struct RuntimeInput {
    pub runtime: String,
}

pub struct EnvironmentInput {
    pub env: String,
}

pub struct ExternalDependenciesInput {
    pub external_dependencies: Vec<String>,
}

pub struct DepsOutputsInput {
    pub dependent_tasks_output_files: String,
    pub transitive: Option<bool>,
}

pub struct WorkingDirectoryInput {
    pub working_directory: String,
}

pub struct JsonInput {
    pub json: String,
    pub fields: Option<Vec<String>>,
    pub exclude_fields: Option<Vec<String>>,
    pub always: Option<bool>,
}

pub enum JsInputs {
    Inputs(InputsInput),
    String(String),
    FileSet(FileSetInput),
    Runtime(RuntimeInput),
    Environment(EnvironmentInput),
    ExternalDependencies(ExternalDependenciesInput),
    DepsOutputs(DepsOutputsInput),
    WorkingDirectory(WorkingDirectoryInput),
    Json(JsonInput),
}

impl<'a> From<&'a JsInputs> for Input<'a> {
    fn from(value: &'a JsInputs) -> Self {
        match value {
            JsInputs::Inputs(inputs) => {
                if let Some(projects) = &inputs.projects {
                    Input::Projects {
                        input: &inputs.input,
                        projects: projects.iter().map(|v| v.as_ref()).collect(),
                        dependencies: inputs.dependencies.unwrap_or(false),
                        always: inputs.always.unwrap_or(false),
                    }
                } else {
                    Input::Inputs {
                        input: &inputs.input,
                        dependencies: inputs.dependencies.unwrap_or(false),
                        always: inputs.always.unwrap_or(false),
                    }
                }
            }
            JsInputs::String(string) => {
                if let Some(rest) = string.strip_prefix('^') {
                    // Check if this is a dependency fileset (starts with {projectRoot} or {workspaceRoot})
                    if rest.starts_with("{projectRoot}") || rest.starts_with("{workspaceRoot}") {
                        Input::FileSet {
                            fileset: rest,
                            dependencies: true,
                            include_ignored: false,
                            always: false,
                        }
                    } else {
                        // This is a named input reference (existing behavior)
                        Input::Inputs {
                            input: rest,
                            dependencies: true,
                            always: false,
                        }
                    }
                } else {
                    Input::String(string)
                }
            }
            JsInputs::FileSet(file_set) => Input::FileSet {
                fileset: &file_set.fileset,
                dependencies: file_set.dependencies.unwrap_or(false),
                include_ignored: file_set.include_ignored.unwrap_or(false),
                always: file_set.always.unwrap_or(false),
            },
            JsInputs::Runtime(runtime) => Input::Runtime(&runtime.runtime),
            JsInputs::Environment(environment) => Input::Environment(&environment.env),
            JsInputs::ExternalDependencies(external_dependencies) => {
                Input::ExternalDependency(&external_dependencies.external_dependencies)
            }
            JsInputs::DepsOutputs(deps_outputs) => Input::DepsOutputs {
                transitive: deps_outputs.transitive.unwrap_or(false),
                dependent_tasks_output_files: &deps_outputs.dependent_tasks_output_files,
            },
            JsInputs::WorkingDirectory(working_directory) => {
                Input::WorkingDirectory(&working_directory.working_directory)
            }
            JsInputs::Json(json_input) => Input::Json {
                json: &json_input.json,
                fields: json_input.fields.as_deref(),
                exclude_fields: json_input.exclude_fields.as_deref(),
                always: json_input.always.unwrap_or(false),
            },
        }
    }
}

/// `always` is carried only by the forms that resolve to files.
#[derive(Debug, Clone)]
pub(crate) enum Input<'a> {
    Inputs {
        input: &'a str,
        dependencies: bool,
        always: bool,
    },
    String(&'a str),
    FileSet {
        fileset: &'a str,
        dependencies: bool,
        include_ignored: bool,
        always: bool,
    },
    Runtime(&'a str),
    Environment(&'a str),
    ExternalDependency(&'a [String]),
    DepsOutputs {
        dependent_tasks_output_files: &'a str,
        transitive: bool,
    },
    Projects {
        projects: Vec<&'a str>,
        input: &'a str,
        dependencies: bool,
        always: bool,
    },
    WorkingDirectory(&'a str),
    Json {
        json: &'a str,
        fields: Option<&'a [String]>,
        exclude_fields: Option<&'a [String]>,
        always: bool,
    },
}

impl Input<'_> {
    pub(crate) fn always(&self) -> bool {
        matches!(
            self,
            Input::Inputs { always: true, .. }
                | Input::FileSet { always: true, .. }
                | Input::Projects { always: true, .. }
                | Input::Json { always: true, .. }
        )
    }

    /// The same input with `always` set, for an input reached through one
    /// that declares it.
    pub(crate) fn into_always(self) -> Self {
        match self {
            Input::Inputs {
                input,
                dependencies,
                ..
            } => Input::Inputs {
                input,
                dependencies,
                always: true,
            },
            Input::FileSet {
                fileset,
                dependencies,
                include_ignored,
                ..
            } => Input::FileSet {
                fileset,
                dependencies,
                include_ignored,
                always: true,
            },
            Input::Projects {
                projects,
                input,
                dependencies,
                ..
            } => Input::Projects {
                projects,
                input,
                dependencies,
                always: true,
            },
            Input::Json {
                json,
                fields,
                exclude_fields,
                ..
            } => Input::Json {
                json,
                fields,
                exclude_fields,
                always: true,
            },
            other => other,
        }
    }
}
