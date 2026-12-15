use crate::tasks::hashing::hashers::{
    ProjectFileIndicesCache, WorkspaceFileIndex, collect_json_input_files,
    collect_project_file_paths_cached, collect_workspace_file_paths, expand_globs,
    resolve_task_output_files,
};
use crate::tasks::hashing::task_hasher::{HashInputs, HashInputsBuilder};
use crate::tasks::types::{HashInstruction, HashPlans};
use crate::types::FileData;
use crate::workspace::ignored_index::IgnoredIndexReader;
use hashbrown::HashSet;
use rayon::prelude::*;
use std::collections::HashMap;
use std::sync::Arc;

pub struct HashPlanInspector {
    all_workspace_files: Arc<Vec<FileData>>,
    project_file_map: Arc<HashMap<String, Vec<FileData>>>,
    workspace_root: String,
    /// Reads the disk without entering the directories the context skips.
    ignored_index: Arc<IgnoredIndexReader>,
    // The workspace files indexed by path, so workspace filesets and
    // disk-backed groups resolve the same way here as in the hasher. Built on
    // first use.
    tracked: WorkspaceFileIndex,
}

impl HashPlanInspector {
    pub fn new(
        all_workspace_files: &Arc<Vec<FileData>>,
        project_file_map: &Arc<HashMap<String, Vec<FileData>>>,
        ignored_index: &Arc<IgnoredIndexReader>,
        workspace_root: String,
    ) -> Self {
        Self {
            all_workspace_files: Arc::clone(all_workspace_files),
            project_file_map: Arc::clone(project_file_map),
            ignored_index: Arc::clone(ignored_index),
            workspace_root,
            tracked: WorkspaceFileIndex::new(Arc::clone(all_workspace_files)),
        }
    }

    pub fn inspect(&self, hash_plans: &HashPlans) -> anyhow::Result<HashMap<String, Vec<String>>> {
        let project_file_indices_cache = ProjectFileIndicesCache::new();
        let pool = &hash_plans.pool;
        let results: Vec<(&String, Vec<String>)> = hash_plans
            .plans
            .iter()
            .flat_map(|(task_id, ids)| {
                ids.ids()
                    .into_owned()
                    .into_iter()
                    .map(move |id| (task_id, id))
            })
            .par_bridge()
            .map(|(task_id, id)| {
                let instruction_ref = pool.get(id);
                let instruction = instruction_ref.value();
                let strings = match instruction {
                    // File-set instructions: resolve to actual file paths
                    HashInstruction::WorkspaceFileSet(_)
                    | HashInstruction::ProjectFileSet(_, _)
                    | HashInstruction::IgnoredFileSet { .. } => {
                        let builder = self
                            .resolve_instruction_inputs(instruction, &project_file_indices_cache)?;
                        builder
                            .files
                            .into_iter()
                            .map(|f| format!("file:{}", f))
                            .collect()
                    }
                    // All other instructions: use the Display format for legacy compatibility
                    _ => vec![instruction.to_string()],
                };
                Ok::<_, anyhow::Error>((task_id, strings))
            })
            .collect::<anyhow::Result<_>>()?;

        Ok(results
            .into_iter()
            .fold(HashMap::new(), |mut acc, (task_id, strings)| {
                acc.entry(task_id.clone()).or_default().extend(strings);
                acc
            }))
    }

    pub fn inspect_inputs(
        &self,
        hash_plans: &HashPlans,
    ) -> anyhow::Result<HashMap<String, HashInputs>> {
        let project_file_indices_cache = ProjectFileIndicesCache::new();
        let pool = &hash_plans.pool;
        let results: Vec<(&String, HashInputsBuilder)> = hash_plans
            .plans
            .iter()
            .flat_map(|(task_id, ids)| {
                ids.ids()
                    .into_owned()
                    .into_iter()
                    .map(move |id| (task_id, id))
            })
            .par_bridge()
            .map(|(task_id, id)| {
                let instruction_ref = pool.get(id);
                let builder = self.resolve_instruction_inputs(
                    instruction_ref.value(),
                    &project_file_indices_cache,
                )?;
                Ok::<_, anyhow::Error>((task_id, builder))
            })
            .collect::<anyhow::Result<_>>()?;

        Ok(results
            .into_iter()
            .fold(HashMap::new(), |mut acc, (task_id, builder)| {
                acc.entry(task_id.clone())
                    .or_insert_with(HashInputsBuilder::default)
                    .extend(builder);
                acc
            })
            .into_iter()
            .map(|(k, v)| (k, v.into()))
            .collect())
    }

    /// Resolves a single `HashInstruction` into its structured inputs without hashing.
    /// Context-dependent variants are handled explicitly with access to workspace files,
    /// project graph, etc. Context-free variants fall through to `instruction.into()`.
    fn resolve_instruction_inputs(
        &self,
        instruction: &HashInstruction,
        project_file_indices_cache: &ProjectFileIndicesCache,
    ) -> anyhow::Result<HashInputsBuilder> {
        match instruction {
            HashInstruction::WorkspaceFileSet(workspace_file_set) => {
                let files = collect_workspace_file_paths(workspace_file_set, &self.tracked)?;
                Ok(HashInputsBuilder {
                    files: files.into_iter().collect(),
                    ..Default::default()
                })
            }
            HashInstruction::ProjectFileSet(project_name, file_sets) => {
                let files = collect_project_file_paths_cached(
                    project_name,
                    file_sets,
                    &self.project_file_map,
                    project_file_indices_cache,
                    None,
                )?;
                Ok(HashInputsBuilder {
                    files: files.into_iter().collect(),
                    ..Default::default()
                })
            }
            HashInstruction::IgnoredFileSet {
                globs,
                project_roots,
                ..
            } => {
                let workspace_root = std::path::Path::new(&self.workspace_root);
                let files = expand_globs(
                    globs,
                    project_roots,
                    &self
                        .ignored_index
                        .index()
                        .disk_source(workspace_root, &|path| self.tracked.tracks(path)),
                )?
                .files;
                Ok(HashInputsBuilder {
                    files: files.into_iter().collect(),
                    ..Default::default()
                })
            }
            HashInstruction::TaskOutput(glob, dep_outputs) => {
                let dep_output_files: HashSet<String> = resolve_task_output_files(
                    std::path::Path::new(&self.workspace_root),
                    glob,
                    dep_outputs,
                    self.ignored_index.index(),
                )
                .map(|files| files.into_iter().collect())
                .unwrap_or_else(|_| dep_outputs.iter().cloned().collect());
                Ok(HashInputsBuilder {
                    dep_outputs: dep_output_files,
                    ..Default::default()
                })
            }
            HashInstruction::JsonFileSet(json) => {
                // Resolve the file paths the JsonFileSet would hash, without
                // reading or parsing any JSON. Field/excludeField filters are
                // irrelevant here — the reported inputs are still the files.
                let matched = collect_json_input_files(
                    &json.json_path,
                    json.project_name.as_deref(),
                    &self.project_file_map,
                    &self.all_workspace_files,
                )?;
                let files: HashSet<String> = matched.into_iter().map(String::from).collect();
                Ok(HashInputsBuilder {
                    files,
                    ..Default::default()
                })
            }
            HashInstruction::TsConfiguration(_project_name) => {
                // Match the hasher behavior: check tsconfig.base.json first, then tsconfig.json
                let tsconfig_file = self
                    .all_workspace_files
                    .iter()
                    .find(|f| f.file == "tsconfig.base.json")
                    .or_else(|| {
                        self.all_workspace_files
                            .iter()
                            .find(|f| f.file == "tsconfig.json")
                    });
                let files: HashSet<String> = tsconfig_file
                    .map(|f| HashSet::from([f.file.clone()]))
                    .unwrap_or_default();
                Ok(HashInputsBuilder {
                    files,
                    ..Default::default()
                })
            }
            // Context-free variants: delegate to From<&HashInstruction>
            other => Ok(other.into()),
        }
    }
}
