use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use super::UltracacheConfigurationResolution;
use super::set::{InputIds, RecordedInputs};

/// One pinned version of a commit's configurations. Reads and caches only the
/// requested tasks, their distinct input lists, and the globs those lists use.
#[napi]
pub struct UltracacheConfigurations {
    resolution: UltracacheConfigurationResolution,
    #[cfg(not(target_arch = "wasm32"))]
    db: super::store::UltracacheConfigurationStore,
    #[cfg(not(target_arch = "wasm32"))]
    version: Option<i64>,
    /// Nx Cloud asked for the folder state of each task's project to be hashed
    /// beside its configuration. Stored with the version, so every process
    /// that reopens it hashes the same way.
    hash_folder_state: bool,
    cache: Mutex<EntryCache>,
}

#[derive(Default)]
pub(super) struct EntryCache {
    pub tasks: HashMap<String, Option<RecordedInputs<InputIds>>>,
    #[cfg(not(target_arch = "wasm32"))]
    pub artifacts: HashMap<u32, RecordedInputs<InputIds>>,
    /// Append-only, so the indices input lists hold stay valid.
    pub globs: Arc<Vec<Arc<str>>>,
    /// A stored glob id's index in `globs`.
    #[cfg(not(target_arch = "wasm32"))]
    pub glob_ids: hashbrown::HashMap<u32, u32>,
    #[cfg(not(target_arch = "wasm32"))]
    pub legacy_globs: HashMap<Arc<str>, u32>,
}

/// The requested tasks that have a configuration, and the globs their ids index.
#[derive(Default)]
pub(crate) struct Entries {
    pub globs: Arc<Vec<Arc<str>>>,
    pub tasks: HashMap<String, RecordedInputs<InputIds>>,
}

impl UltracacheConfigurations {
    #[cfg(not(target_arch = "wasm32"))]
    pub(super) fn new(
        resolution: UltracacheConfigurationResolution,
        db: super::store::UltracacheConfigurationStore,
        version: Option<i64>,
        hash_folder_state: bool,
    ) -> Self {
        Self {
            resolution,
            db,
            version,
            hash_folder_state,
            cache: Mutex::default(),
        }
    }

    /// The same version, with an entry cache of its own
    #[cfg(not(target_arch = "wasm32"))]
    pub(crate) fn reopened(&self) -> Self {
        Self::new(
            self.resolution.clone(),
            self.db.clone(),
            self.version,
            self.hash_folder_state,
        )
    }

    #[cfg(all(test, not(target_arch = "wasm32")))]
    pub(crate) fn with_folder_state(mut self, on: bool) -> Self {
        self.hash_folder_state = on;
        self
    }

    #[cfg(all(test, not(target_arch = "wasm32")))]
    pub(super) fn cached_counts(&self) -> (usize, usize, usize) {
        let cache = self.cache.lock().unwrap();
        (cache.tasks.len(), cache.artifacts.len(), cache.globs.len())
    }
}

#[napi]
impl UltracacheConfigurations {
    #[napi(getter)]
    pub fn commit(&self) -> String {
        self.resolution.requested_commit.clone()
    }

    #[napi(getter)]
    pub fn resolution(&self) -> UltracacheConfigurationResolution {
        self.resolution.clone()
    }

    pub(crate) fn resolution_ref(&self) -> &UltracacheConfigurationResolution {
        &self.resolution
    }

    pub(crate) fn hashes_folder_state(&self) -> bool {
        self.hash_folder_state
    }

    pub(crate) fn entries_for(&self, task_ids: &[&str]) -> anyhow::Result<Entries> {
        let mut cache = self.cache.lock().unwrap();
        let missing: Vec<&str> = task_ids
            .iter()
            .copied()
            .filter(|id| !cache.tasks.contains_key(*id))
            .collect();
        if !missing.is_empty() {
            #[cfg(not(target_arch = "wasm32"))]
            self.db
                .read_entries(self.version, &self.resolution, &missing, &mut cache)?;
            for id in missing {
                cache.tasks.entry(id.to_string()).or_insert(None);
            }
        }
        Ok(Entries {
            tasks: task_ids
                .iter()
                .filter_map(|id| {
                    cache
                        .tasks
                        .get(*id)?
                        .as_ref()
                        .map(|entry| ((*id).to_string(), entry.clone()))
                })
                .collect(),
            globs: cache.globs.clone(),
        })
    }
}
