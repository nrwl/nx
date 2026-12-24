//! A snapshot refers to input lists, which in turn refer to one copy of each glob.
#[cfg(not(target_arch = "wasm32"))]
use std::collections::HashMap;
use std::sync::Arc;

#[cfg(not(target_arch = "wasm32"))]
use serde::Deserialize;

/// Shared by the eligibility walk and hash planner. Sorted by glob text.
pub(crate) type SharedInputs = Arc<[Arc<str>]>;

/// A task's inputs as indices into its handle's globs, in glob-text order.
pub(crate) type InputIds = Arc<[u32]>;

/// What Nx keeps from an artifact. The same reads under different policies
/// are distinct configurations, even though the glob dictionary is shared.
#[derive(Clone, PartialEq, Eq, Hash)]
pub(crate) struct RecordedInputs<T> {
    pub inputs: T,
    pub include_unstable_files: Option<bool>,
}

/// The original Nx Cloud object and the JSON row written by older Nx versions.
/// Only observed reads participate in hashing.
#[cfg(not(target_arch = "wasm32"))]
#[derive(Deserialize)]
pub(super) struct LegacyEntry {
    #[serde(rename = "commit")]
    pub _commit: String,
    pub inputs: Vec<String>,
    #[serde(rename = "includeUnstableFiles")]
    pub include_unstable_files: Option<bool>,
}

#[cfg(not(target_arch = "wasm32"))]
#[derive(Default)]
pub(super) struct CompactSet {
    pub globs: Vec<Arc<str>>,
    glob_ids: HashMap<Arc<str>, u32>,
    pub artifacts: HashMap<RecordedInputs<Vec<u32>>, u32>,
    pub tasks: HashMap<String, u32>,
    /// The manifest's `hashFolderState`.
    pub hash_folder_state: bool,
}

#[cfg(not(target_arch = "wasm32"))]
impl CompactSet {
    pub fn intern_glob(&mut self, glob: String) -> u32 {
        if let Some(&id) = self.glob_ids.get(glob.as_str()) {
            return id;
        }
        let id = self.globs.len() as u32;
        let glob: Arc<str> = glob.into();
        self.globs.push(glob.clone());
        self.glob_ids.insert(glob, id);
        id
    }

    pub fn intern_artifact(&mut self, mut artifact: RecordedInputs<Vec<u32>>) -> u32 {
        artifact.inputs.sort_unstable();
        artifact.inputs.dedup();
        let next = self.artifacts.len() as u32;
        *self.artifacts.entry(artifact).or_insert(next)
    }

    pub fn add_legacy(
        &mut self,
        task_id: String,
        inputs: Vec<String>,
        include_unstable_files: Option<bool>,
    ) {
        let ids = inputs
            .into_iter()
            .map(|glob| self.intern_glob(glob))
            .collect();
        let artifact = self.intern_artifact(RecordedInputs {
            inputs: ids,
            include_unstable_files,
        });
        self.tasks.insert(task_id, artifact);
    }
}
