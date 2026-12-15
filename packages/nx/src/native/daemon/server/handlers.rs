//! The requests the daemon answers itself: everything whose work is the
//! workspace context, outputs tracking or task history.

use std::collections::HashMap;

use serde::{Deserialize, Serialize};

use crate::glob::plugin_globs::PluginGlobs;
use crate::ipc::framing::Format;
use crate::tasks::task_history::TaskRun;
use crate::tasks::types::TaskTarget;
use crate::types::FileData;
use crate::workspace::outputs_tracking::TaskOutputs;

use super::reply;
use super::state::State;

/// The requests [`handle`] serves. Every other type goes to the JS host.
#[derive(Debug, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "SCREAMING_SNAKE_CASE",
    rename_all_fields = "camelCase"
)]
pub enum RustRequest {
    Ping,
    RequestShutdown,
    ForceShutdown,
    Glob {
        globs: Vec<String>,
        #[serde(default)]
        exclude: Option<Vec<String>>,
    },
    MultiGlob {
        globs: Vec<String>,
        #[serde(default)]
        exclude: Option<Vec<String>>,
    },
    GlobPluginFiles {
        plugins: Vec<PluginGlobs>,
    },
    GetContextFileData,
    GetNxWorkspaceFiles {
        project_root_map: HashMap<String, String>,
    },
    GetFilesInDirectory {
        dir: String,
    },
    ExpandFilesInput {
        globs: Vec<String>,
        project_roots: Vec<String>,
    },
    HashGlob {
        globs: Vec<String>,
        #[serde(default)]
        exclude: Option<Vec<String>>,
    },
    HashMultiGlob {
        glob_groups: Vec<Vec<String>>,
    },
    RecordOutputsHashBatch {
        data: Vec<TaskOutputs>,
    },
    OutputsHashesMatchBatch {
        data: Vec<TaskOutputs>,
    },
    GetFlakyTasks {
        hashes: Vec<String>,
    },
    GetEstimatedTaskTimings {
        targets: Vec<TaskTarget>,
    },
    RecordTaskRuns {
        task_runs: Vec<TaskRun>,
    },
    UpdateWorkspaceContext {
        created_files: Vec<String>,
        updated_files: Vec<String>,
        deleted_files: Vec<String>,
    },
}

impl RustRequest {
    pub const TYPES: &'static [&'static str] = &[
        "PING",
        "REQUEST_SHUTDOWN",
        "FORCE_SHUTDOWN",
        "GLOB",
        "MULTI_GLOB",
        "GLOB_PLUGIN_FILES",
        "GET_CONTEXT_FILE_DATA",
        "GET_NX_WORKSPACE_FILES",
        "GET_FILES_IN_DIRECTORY",
        "EXPAND_FILES_INPUT",
        "HASH_GLOB",
        "HASH_MULTI_GLOB",
        "RECORD_OUTPUTS_HASH_BATCH",
        "OUTPUTS_HASHES_MATCH_BATCH",
        "GET_FLAKY_TASKS",
        "GET_ESTIMATED_TASK_TIMINGS",
        "RECORD_TASK_RUNS",
        "UPDATE_WORKSPACE_CONTEXT",
    ];
}

/// What the connection does after replying.
#[derive(Debug, PartialEq)]
pub enum After {
    Continue,
    Shutdown(&'static str),
}

#[derive(Serialize)]
struct Empty {}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct WorkspaceFilesReply {
    project_file_map: HashMap<String, Vec<FileData>>,
    global_files: Vec<FileData>,
    /// JS handles never survive a socket; JS clients read these as `{}`.
    external_references: Option<ExternalsReply>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ExternalsReply {
    project_files: Empty,
    global_files: Empty,
    all_workspace_files: Empty,
    ignored_index: Empty,
}

/// Answers one request in the client's format. Runs on a blocking thread:
/// globbing and hashing read the whole file index.
pub fn handle(
    state: &State,
    request: RustRequest,
    open_connections: usize,
    format: Format,
) -> anyhow::Result<(Vec<u8>, After)> {
    let context = state.context();
    let ok = |value: &dyn erased::Encode| value.encode(format);
    let reply = match request {
        RustRequest::Ping => ok(&true)?,
        RustRequest::RequestShutdown => {
            // The one open connection is the client asking.
            let after = if open_connections > 1 {
                After::Continue
            } else {
                After::Shutdown("Request to shutdown")
            };
            return Ok((ok(&Empty {})?, after));
        }
        RustRequest::ForceShutdown => {
            return Ok((ok(&Empty {})?, After::Shutdown("Request to shutdown")));
        }
        RustRequest::Glob { globs, exclude } => ok(&context.glob(globs, exclude)?)?,
        RustRequest::MultiGlob { globs, exclude } => ok(&context.multi_glob(globs, exclude)?)?,
        RustRequest::GlobPluginFiles { plugins } => ok(&context.glob_plugin_files(&plugins)?)?,
        RustRequest::GetContextFileData => ok(&context.all_file_data())?,
        RustRequest::GetNxWorkspaceFiles { project_root_map } => {
            let files = context.get_workspace_files(project_root_map)?;
            ok(&WorkspaceFilesReply {
                project_file_map: files.project_file_map,
                global_files: files.global_files,
                external_references: files.external_references.map(|_| ExternalsReply {
                    project_files: Empty {},
                    global_files: Empty {},
                    all_workspace_files: Empty {},
                    ignored_index: Empty {},
                }),
            })?
        }
        RustRequest::GetFilesInDirectory { dir } => ok(&context.get_files_in_directory(dir))?,
        RustRequest::ExpandFilesInput {
            globs,
            project_roots,
        } => ok(&context.expand_files_input(globs, Some(project_roots))?)?,
        RustRequest::HashGlob { globs, exclude } => {
            ok(&context.hash_files_matching_glob(globs, exclude)?)?
        }
        RustRequest::HashMultiGlob { glob_groups } => {
            ok(&context.hash_files_matching_globs(glob_groups)?)?
        }
        RustRequest::RecordOutputsHashBatch { data } => {
            context.record_outputs(data);
            ok(&Empty {})?
        }
        RustRequest::OutputsHashesMatchBatch { data } => ok(&context.outputs_unchanged(data))?,
        RustRequest::GetFlakyTasks { hashes } => {
            ok(&state.task_history()?.get_flaky_tasks(hashes)?)?
        }
        RustRequest::GetEstimatedTaskTimings { targets } => {
            ok(&state.task_history()?.get_estimated_task_timings(targets)?)?
        }
        RustRequest::RecordTaskRuns { task_runs } => {
            state.task_history()?.record_task_runs(task_runs)?;
            ok(&Empty {})?
        }
        RustRequest::UpdateWorkspaceContext {
            created_files,
            updated_files,
            deleted_files,
        } => {
            let updated = created_files.into_iter().chain(updated_files).collect();
            state.take_and_forward(|| context.incremental_update(updated, deleted_files));
            ok(&Empty {})?
        }
    };
    Ok((reply, After::Continue))
}

/// Lets `handle` encode replies of different types through one closure.
mod erased {
    use super::*;

    pub trait Encode {
        fn encode(&self, format: Format) -> anyhow::Result<Vec<u8>>;
    }

    impl<T: Serialize> Encode for T {
        fn encode(&self, format: Format) -> anyhow::Result<Vec<u8>> {
            reply::encode(self, format)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ipc::framing::deserialize;

    #[test]
    fn every_listed_type_deserializes_and_no_other_does() {
        for kind in RustRequest::TYPES {
            if let Err(error) =
                deserialize::<RustRequest>(format!(r#"{{"type":"{kind}"}}"#).as_bytes(), None)
            {
                let error = error.to_string();
                assert!(!error.contains("unknown variant"), "{kind}: {error}");
            }
        }
        assert!(
            deserialize::<RustRequest>(br#"{"type":"REQUEST_PROJECT_GRAPH"}"#, None)
                .unwrap_err()
                .to_string()
                .contains("unknown variant")
        );
    }

    #[test]
    fn task_runs_keep_their_integer_timestamps() {
        let request: RustRequest = deserialize(
            br#"{"type":"RECORD_TASK_RUNS","taskRuns":[{"hash":"h","status":"success","code":0,"start":1765800000000,"end":1765800001000}]}"#,
            None,
        )
        .unwrap();
        let RustRequest::RecordTaskRuns { task_runs } = request else {
            panic!("wrong variant")
        };
        assert_eq!(task_runs[0].end - task_runs[0].start, 1000);
    }
}
