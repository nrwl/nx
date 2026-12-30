use std::collections::HashMap;
use std::sync::Arc;

use napi::bindgen_prelude::External;
use nx_core::affected::tasks::selection as core;
use nx_core::project_graph::hashing::HashingProjectGraph;
use nx_core::tasks::types::HashPlans;
use nx_core::workspace::types::ProjectFiles;

use super::changed_contents::{ChangedFileStatus, FileRevisions};
use super::touched::TaskInputMatches;
use crate::tasks::types::TaskGraph;

#[napi(object)]
pub struct AffectedTasksOptions {
    /// `createNodes` globs of every loaded plugin. Resolved in TypeScript because
    /// `getPlugins` is async and spawns plugin workers.
    pub project_glob_patterns: Vec<String>,
    pub workspace_root: String,
    /// Tasks touched whatever their plan says: those of projects a dependency
    /// change names outright (`projectsAffectedByDependencyUpdates`, or a
    /// workspace project the root package.json depends on), and those whose
    /// executor hashes outside its plan. Ids not in the task graph are ignored.
    pub always_touched_task_ids: Vec<String>,
    /// External node names whose version or integrity moved. A plan carries them
    /// as `External(name)`, so a package is matched the way a path is.
    pub changed_externals: Vec<String>,
    /// Ecosystems whose manifest changed without the change being pinnable to
    /// packages, `npm` for a lock file. Every node of that type counts as
    /// moved, and a node of any other type does not: a pnpm lock file cannot
    /// have moved a Maven artifact.
    pub changed_external_types: Vec<String>,
    /// Projects `--exclude` names. Their tasks are dropped from the selection
    /// after the walk, so they still carry a change to the tasks reading them.
    pub excluded_projects: Vec<String>,
    /// The targets the command asked for. The graph also holds what they depend
    /// on, which carries a change but is only ever run as a dependency.
    pub targets: Vec<String>,
    /// Where a field-filtered JSON input's file is read at both ends of the diff.
    /// Unset, as for `--files`, such a file counts as changed whole.
    pub revisions: Option<FileRevisions>,
    /// The runner's `selectivelyHashTsConfig`: a task hashes only its own
    /// project's tsconfig `paths` entries, rather than none.
    pub selectively_hash_ts_config: bool,
    /// Whether to return why each task was reached, for `--explain`.
    pub explain: bool,
    /// Whether each changed file was added, edited or deleted, keyed by its
    /// path as in the changed files. Unset when the files were named rather
    /// than diffed (`--files`, `--stdin`): the folder-state check then guesses.
    #[napi(ts_type = "Record<string, 'added' | 'modified' | 'deleted'>")]
    pub changed_file_statuses: Option<HashMap<String, ChangedFileStatus>>,
}

#[napi(object)]
pub struct AffectedTaskSelection {
    /// Every affected task, sorted.
    pub affected: Vec<String>,
    /// `affected` plus everything it depends on, sorted: what a run keeps.
    pub required: Vec<String>,
    /// Why the change reached each task. Only when `explain` was asked for.
    pub explanation: Option<AffectedTaskExplanation>,
}

/// Why the change reached each task. Covers every task it reached, not just
/// the selection, so a reason naming a producer can be looked up too.
#[napi(object)]
pub struct AffectedTaskExplanation {
    /// The reached tasks the change touched directly, sorted: a matched input,
    /// or always touched. Every other reached task was carried through outputs.
    pub touched: Vec<String>,
    /// Consumer -> the reached producers whose outputs it reads.
    pub producers_of: HashMap<String, Vec<String>>,
    /// Changed project configs no longer on disk. Every task was seeded for them.
    pub deleted_project_configs: Vec<String>,
    /// What each matching plan instruction matched. Shared rather than copied
    /// per task: one lib's fileset can be in the plan of every dependent.
    pub input_matches: Vec<TaskInputMatches>,
    /// Per reached task, the indexes of the matches above that its plan holds.
    pub task_input_matches: HashMap<String, Vec<u32>>,
}

impl From<AffectedTasksOptions> for core::AffectedTasksOptions {
    fn from(options: AffectedTasksOptions) -> Self {
        Self {
            project_glob_patterns: options.project_glob_patterns,
            workspace_root: options.workspace_root,
            always_touched_task_ids: options.always_touched_task_ids,
            changed_externals: options.changed_externals,
            changed_external_types: options.changed_external_types,
            excluded_projects: options.excluded_projects,
            targets: options.targets,
            revisions: options.revisions.map(Into::into),
            selectively_hash_ts_config: options.selectively_hash_ts_config,
            explain: options.explain,
            changed_file_statuses: options.changed_file_statuses.map(|statuses| {
                statuses
                    .into_iter()
                    .map(|(file, status)| (file, status.into()))
                    .collect()
            }),
        }
    }
}

impl From<core::AffectedTaskSelection> for AffectedTaskSelection {
    fn from(selection: core::AffectedTaskSelection) -> Self {
        Self {
            affected: selection.affected,
            required: selection.required,
            explanation: selection.explanation.map(Into::into),
        }
    }
}

impl From<core::AffectedTaskExplanation> for AffectedTaskExplanation {
    fn from(explanation: core::AffectedTaskExplanation) -> Self {
        Self {
            touched: explanation.touched,
            producers_of: explanation.producers_of,
            deleted_project_configs: explanation.deleted_project_configs,
            input_matches: explanation
                .input_matches
                .into_iter()
                .map(Into::into)
                .collect(),
            task_input_matches: explanation.task_input_matches,
        }
    }
}

#[napi]
pub fn affected_tasks(
    project_graph: &External<Arc<HashingProjectGraph>>,
    #[napi(ts_arg_type = "ExternalObject<Record<string, Array<HashInstruction>>>")]
    hash_plans: &External<HashPlans>,
    task_graph: TaskGraph,
    changed_files: Vec<String>,
    options: AffectedTasksOptions,
    // Each project's files in the file map the hash reads, for the
    // folder-state check. Unset when the caller has none: any change then
    // counts as moving a folder's state.
    #[napi(ts_arg_type = "ExternalObject<Record<string, Array<FileData>>> | undefined | null")]
    project_files: Option<&External<Arc<ProjectFiles>>>,
) -> napi::Result<AffectedTaskSelection> {
    Ok(core::compute_affected_task_selection(
        project_graph,
        hash_plans,
        &task_graph.into(),
        &changed_files,
        project_files.map(|files| files.as_ref().as_ref()),
        &options.into(),
    )?
    .into())
}
