use nx_project_graph::config::project::{InputDefinition, InputEntry};
use nx_project_graph::config::ts_types::StringOrStrings;

impl<'a> From<&'a InputEntry> for Input<'a> {
    fn from(value: &'a InputEntry) -> Self {
        match value {
            InputEntry::Named(name) => name.as_str().into(),
            InputEntry::Definition(definition) => definition.into(),
        }
    }
}

impl<'a> From<&'a str> for Input<'a> {
    fn from(value: &'a str) -> Self {
        let Some(rest) = value.strip_prefix('^') else {
            return Input::String(value);
        };
        if rest.starts_with("{projectRoot}") || rest.starts_with("{workspaceRoot}") {
            Input::FileSet {
                fileset: rest,
                dependencies: true,
                include_ignored: false,
                always: false,
            }
        } else {
            Input::Inputs {
                input: rest,
                dependencies: true,
                always: false,
            }
        }
    }
}

impl<'a> From<&'a InputDefinition> for Input<'a> {
    fn from(value: &'a InputDefinition) -> Self {
        match value {
            InputDefinition::Input {
                input,
                projects: Some(projects),
                dependencies,
                always,
                ..
            } => Input::Projects {
                input,
                projects: match projects {
                    StringOrStrings::String(project) => vec![project.as_str()],
                    StringOrStrings::Strings(projects) => {
                        projects.iter().map(String::as_str).collect()
                    }
                },
                dependencies: dependencies.unwrap_or(false),
                always: always.unwrap_or(false),
            },
            InputDefinition::Input {
                input,
                projects: None,
                dependencies,
                always,
                ..
            } => Input::Inputs {
                input,
                dependencies: dependencies.unwrap_or(false),
                always: always.unwrap_or(false),
            },
            InputDefinition::Fileset {
                fileset,
                dependencies,
                include_ignored,
                always,
                ..
            } => Input::FileSet {
                fileset,
                dependencies: dependencies.unwrap_or(false),
                include_ignored: include_ignored.unwrap_or(false),
                always: always.unwrap_or(false),
            },
            InputDefinition::Runtime { runtime, .. } => Input::Runtime(runtime),
            InputDefinition::Env { env, .. } => Input::Environment(env),
            InputDefinition::ExternalDependencies {
                external_dependencies,
                ..
            } => Input::ExternalDependency(external_dependencies),
            InputDefinition::DependentTasksOutputFiles {
                dependent_tasks_output_files,
                transitive,
                ..
            } => Input::DepsOutputs {
                dependent_tasks_output_files,
                transitive: transitive.unwrap_or(false),
            },
            InputDefinition::WorkingDirectory {
                working_directory, ..
            } => Input::WorkingDirectory(working_directory),
            InputDefinition::Json {
                json,
                fields,
                exclude_fields,
                always,
                ..
            } => Input::Json {
                json,
                fields: fields.as_deref(),
                exclude_fields: exclude_fields.as_deref(),
                always: always.unwrap_or(false),
            },
            InputDefinition::Projects { .. } => Input::ProjectsOnly,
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
    /// An input object with `projects` and no `input`, which hashing
    /// rejects as TS does.
    ProjectsOnly,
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
