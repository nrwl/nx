use std::collections::HashMap;

use napi::Either;
use napi::bindgen_prelude::Either9;
use nx_core::types as core;

#[napi(object)]
pub struct InputsInput {
    pub input: String,
    /// With `projects`: the selected projects' dependencies' `input`, as `^input`
    /// resolves for each, instead of the projects' own files.
    pub dependencies: Option<bool>,
    pub projects: Option<Either<String, Vec<String>>>,
    /// Keep the files this input resolves to in the hash even when the task
    /// is hashed from its ultracache recording.
    pub always: Option<bool>,
}

#[napi(object)]
pub struct FileSetInput {
    pub fileset: String,
    pub dependencies: Option<bool>,
    /// Hash the glob straight from disk (so gitignored/generated files count)
    /// instead of the workspace file map.
    pub include_ignored: Option<bool>,
    /// Keep the matched files in the hash even when the task is hashed from
    /// its ultracache recording.
    pub always: Option<bool>,
}

#[napi(object)]
pub struct RuntimeInput {
    pub runtime: String,
}

#[napi(object)]
pub struct EnvironmentInput {
    pub env: String,
}

#[napi(object)]
pub struct ExternalDependenciesInput {
    pub external_dependencies: Vec<String>,
}

#[napi(object)]
pub struct DepsOutputsInput {
    pub dependent_tasks_output_files: String,
    pub transitive: Option<bool>,
}

#[napi(object)]
pub struct WorkingDirectoryInput {
    pub working_directory: String,
}

#[napi(object)]
pub struct JsonInput {
    pub json: String,
    pub fields: Option<Vec<String>>,
    pub exclude_fields: Option<Vec<String>>,
    /// Keep the file in the hash even when the task is hashed from its
    /// ultracache recording.
    pub always: Option<bool>,
}

pub type JsInputs = Either9<
    InputsInput,
    String,
    FileSetInput,
    RuntimeInput,
    EnvironmentInput,
    ExternalDependenciesInput,
    DepsOutputsInput,
    WorkingDirectoryInput,
    JsonInput,
>;

pub fn core_input(input: JsInputs) -> core::JsInputs {
    match input {
        Either9::A(inputs) => core::JsInputs::Inputs(core::InputsInput {
            input: inputs.input,
            dependencies: inputs.dependencies,
            projects: inputs.projects.map(|projects| match projects {
                Either::A(project) => vec![project],
                Either::B(projects) => projects,
            }),
            always: inputs.always,
        }),
        Either9::B(string) => core::JsInputs::String(string),
        Either9::C(file_set) => core::JsInputs::FileSet(core::FileSetInput {
            fileset: file_set.fileset,
            dependencies: file_set.dependencies,
            include_ignored: file_set.include_ignored,
            always: file_set.always,
        }),
        Either9::D(runtime) => core::JsInputs::Runtime(core::RuntimeInput {
            runtime: runtime.runtime,
        }),
        Either9::E(environment) => core::JsInputs::Environment(core::EnvironmentInput {
            env: environment.env,
        }),
        Either9::F(external) => {
            core::JsInputs::ExternalDependencies(core::ExternalDependenciesInput {
                external_dependencies: external.external_dependencies,
            })
        }
        Either9::G(deps_outputs) => core::JsInputs::DepsOutputs(core::DepsOutputsInput {
            dependent_tasks_output_files: deps_outputs.dependent_tasks_output_files,
            transitive: deps_outputs.transitive,
        }),
        Either9::H(working_directory) => {
            core::JsInputs::WorkingDirectory(core::WorkingDirectoryInput {
                working_directory: working_directory.working_directory,
            })
        }
        Either9::I(json) => core::JsInputs::Json(core::JsonInput {
            json: json.json,
            fields: json.fields,
            exclude_fields: json.exclude_fields,
            always: json.always,
        }),
    }
}

pub fn core_named_inputs(
    named_inputs: HashMap<String, Vec<JsInputs>>,
) -> HashMap<String, Vec<core::JsInputs>> {
    named_inputs
        .into_iter()
        .map(|(name, inputs)| (name, inputs.into_iter().map(core_input).collect()))
        .collect()
}
