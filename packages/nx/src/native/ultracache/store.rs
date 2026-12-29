use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::rc::Rc;
use std::sync::{Arc, Mutex};

use anyhow::{Context, Result, ensure};
use napi::bindgen_prelude::{External, JsObjectValue, Object};
use rayon::prelude::*;
use rusqlite::{params, types::Value};
use tracing::debug;

use super::configurations::EntryCache;
use super::set::{CompactSet, LegacyEntry, RecordedInputs};
use super::{
    UltracacheConfigurationImportOptions, UltracacheConfigurationResolution,
    UltracacheConfigurations, files,
};
use crate::native::db::connection::NxDbConnection;
use crate::native::utils::time::current_timestamp_millis;

pub type Db = Arc<Mutex<NxDbConnection>>;

/// The workspace database's Ultracache configurations, pinned by commit and fetch time.
#[napi]
#[derive(Clone)]
pub struct UltracacheConfigurationStore {
    db: Db,
}

fn invalid_response(error: impl std::fmt::Display) -> napi::Error<String> {
    napi::Error::new(
        "INVALID_RESPONSE".into(),
        format!("Nx Cloud returned unreadable Ultracache configurations: {error}"),
    )
}

#[napi]
impl UltracacheConfigurationStore {
    #[napi(constructor)]
    pub fn new(
        #[napi(ts_arg_type = "ExternalObject<NxDbConnection>")] db: &External<Db>,
    ) -> napi::Result<Self, String> {
        // Existing workspace databases acquire the new tables on first use.
        db.lock()
            .unwrap()
            .execute_batch(SCHEMA)
            .map_err(|err| napi::Error::new("STORE_UNAVAILABLE".into(), err.to_string()))?;
        Ok(Self { db: Arc::clone(db) })
    }

    /// Compatibility with consumers of the original native JSON importer.
    #[napi(js_name = "import")]
    pub fn import_set(
        &self,
        options: UltracacheConfigurationImportOptions,
    ) -> napi::Result<UltracacheConfigurations, String> {
        let entries: HashMap<String, LegacyEntry> =
            serde_json::from_str(&options.configurations_json).map_err(invalid_response)?;
        let mut set = CompactSet::default();
        for (id, entry) in entries {
            set.add_legacy(id, entry.inputs, entry.include_unstable_files);
        }
        set.hash_folder_state = options.hash_folder_state.unwrap_or(false);
        self.publish(options.requested_commit, set, None)
    }

    /// Imports the older Cloud API one JS property at a time.
    #[napi]
    pub fn import_entries(
        &self,
        requested_commit: String,
        #[napi(
            ts_arg_type = "Readonly<Record<string, { commit: string; inputs: readonly string[]; includeUnstableFiles?: boolean }>>"
        )]
        configurations: Object<'_>,
    ) -> napi::Result<UltracacheConfigurations, String> {
        let mut set = CompactSet::default();
        for id in Object::keys(&configurations).map_err(invalid_response)? {
            if !configurations
                .has_own_property(&id)
                .map_err(invalid_response)?
            {
                continue;
            }
            let entry = configurations
                .get::<Object>(&id)
                .map_err(invalid_response)?
                .ok_or_else(|| invalid_response("missing task configuration"))?;
            entry
                .get::<String>("commit")
                .map_err(invalid_response)?
                .ok_or_else(|| invalid_response("missing commit"))?;
            let inputs = entry
                .get::<Vec<String>>("inputs")
                .map_err(invalid_response)?
                .ok_or_else(|| invalid_response("missing inputs"))?;
            let include_unstable_files = entry
                .get::<Option<bool>>("includeUnstableFiles")
                .map_err(invalid_response)?
                .flatten();
            set.add_legacy(id, inputs, include_unstable_files);
        }
        self.publish(requested_commit, set, None)
    }

    /// Verifies and imports the immutable manifest and its referenced objects,
    /// unless `get` already returns the set this manifest stored.
    #[napi]
    pub fn import_files(
        &self,
        requested_commit: String,
        manifest_path: PathBuf,
        files_directory: PathBuf,
    ) -> napi::Result<UltracacheConfigurations, String> {
        let manifest = files::read_manifest(&manifest_path).map_err(invalid_response)?;
        if let Some(stored) = self.stored_bundle(&requested_commit, &manifest.sha) {
            return Ok(stored);
        }
        let set = files::read(&manifest, &files_directory).map_err(invalid_response)?;
        self.publish(requested_commit, set, Some(&manifest.sha))
    }

    /// The newest stored set for this commit, reading only its summary. A set
    /// in the second half of its retention is not returned, so a run that
    /// starts from this has the other half before a publish deletes its set.
    #[napi]
    pub fn get(&self, commit: String) -> Option<UltracacheConfigurations> {
        let fresh = current_timestamp_millis() - RETENTION_MILLIS / 2;
        self.open(commit, None)
            .filter(|stored| stored.resolution_ref().fetched_at >= fresh)
    }

    /// The exact version handed to the worker by its coordinator.
    #[napi]
    pub fn get_version(&self, commit: String, fetched_at: i64) -> Option<UltracacheConfigurations> {
        self.open(commit, Some(fetched_at))
    }
}

// Older Nx clients keep reading and writing the two original tables. Keeping
// compact versions separate prevents those clients from opening a partial set.
// A version in the original tables never hashes the folder state: those
// clients predate it. The switch belongs to a compact version, and each
// import publishes a new one with its own `fetched_at`, so one
// (commit, fetched_at) pin never mixes the two.
const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS io_snapshot_versions (
    commit_sha TEXT NOT NULL, fetched_at INTEGER NOT NULL, tasks INTEGER NOT NULL,
    PRIMARY KEY (commit_sha, fetched_at)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS io_snapshot_entries (
    commit_sha TEXT NOT NULL, fetched_at INTEGER NOT NULL, task_id TEXT NOT NULL, entry TEXT NOT NULL,
    PRIMARY KEY (commit_sha, fetched_at, task_id)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS io_snapshot_compact_versions (
    id INTEGER PRIMARY KEY, commit_sha TEXT NOT NULL, fetched_at INTEGER NOT NULL, tasks INTEGER NOT NULL,
    UNIQUE (commit_sha, fetched_at)
);
CREATE TABLE IF NOT EXISTS io_snapshot_compact_tasks (
    version INTEGER NOT NULL, task_id TEXT NOT NULL, artifact INTEGER NOT NULL,
    PRIMARY KEY (version, task_id)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS io_snapshot_compact_artifacts (
    version INTEGER NOT NULL, id INTEGER NOT NULL, inputs BLOB NOT NULL,
    PRIMARY KEY (version, id)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS io_snapshot_compact_artifact_settings (
    version INTEGER NOT NULL, artifact INTEGER NOT NULL, include_unstable_files INTEGER NOT NULL,
    PRIMARY KEY (version, artifact)
) WITHOUT ROWID;
-- Older Nx clients can expire a version too, without knowing about its settings.
CREATE TRIGGER IF NOT EXISTS io_snapshot_delete_artifact_settings
AFTER DELETE ON io_snapshot_compact_versions BEGIN
    DELETE FROM io_snapshot_compact_artifact_settings WHERE version = OLD.id;
END;
CREATE TABLE IF NOT EXISTS io_snapshot_compact_globs (
    version INTEGER NOT NULL, id INTEGER NOT NULL, glob TEXT NOT NULL,
    PRIMARY KEY (version, id)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS io_snapshot_compact_manifests (
    version INTEGER PRIMARY KEY, manifest_sha TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS io_snapshot_compact_features (
    version INTEGER NOT NULL, feature TEXT NOT NULL,
    PRIMARY KEY (version, feature)
) WITHOUT ROWID;
";

// `get` hands out a set for the first half of this, which leaves a run the rest.
const RETENTION_MILLIS: i64 = 24 * 60 * 60 * 1000;

const DELETE_EXPIRED: [&str; 8] = [
    "DELETE FROM io_snapshot_compact_globs WHERE version IN (SELECT id FROM io_snapshot_compact_versions WHERE fetched_at < ?1)",
    "DELETE FROM io_snapshot_compact_artifacts WHERE version IN (SELECT id FROM io_snapshot_compact_versions WHERE fetched_at < ?1)",
    "DELETE FROM io_snapshot_compact_tasks WHERE version IN (SELECT id FROM io_snapshot_compact_versions WHERE fetched_at < ?1)",
    "DELETE FROM io_snapshot_compact_features WHERE version IN (SELECT id FROM io_snapshot_compact_versions WHERE fetched_at < ?1)",
    "DELETE FROM io_snapshot_compact_manifests WHERE version IN (SELECT id FROM io_snapshot_compact_versions WHERE fetched_at < ?1)",
    "DELETE FROM io_snapshot_compact_versions WHERE fetched_at < ?1",
    "DELETE FROM io_snapshot_entries WHERE (commit_sha, fetched_at) IN (SELECT commit_sha, fetched_at FROM io_snapshot_versions WHERE fetched_at < ?1)",
    "DELETE FROM io_snapshot_versions WHERE fetched_at < ?1",
];

/// The `io_snapshot_compact_features` row of a version whose manifest set
/// `hashFolderState`. A separate table, so older Nx versions sharing the
/// database keep reading and writing versions as before.
const FOLDER_STATE: &str = "hashFolderState";

fn integers(ids: impl Iterator<Item = u32>) -> Rc<Vec<Value>> {
    Rc::new(ids.map(|id| Value::Integer(id.into())).collect())
}

impl UltracacheConfigurationStore {
    /// The stored version of this bundle, if `get` returns it: the commit's
    /// newest set, and not one about to expire.
    fn stored_bundle(&self, commit: &str, manifest_sha: &str) -> Option<UltracacheConfigurations> {
        let fetched_at: i64 = self
            .db
            .lock()
            .unwrap()
            .query_row(
                "SELECT v.fetched_at FROM io_snapshot_compact_versions v
             JOIN io_snapshot_compact_manifests m ON m.version = v.id AND m.manifest_sha = ?2
             WHERE v.commit_sha = ?1 AND v.fetched_at = (
                SELECT MAX(fetched_at) FROM io_snapshot_compact_versions WHERE commit_sha = ?1)",
                params![commit, manifest_sha],
                |row| row.get(0),
            )
            .ok()??;
        let newest = self.get(commit.to_string())?;
        (newest.resolution_ref().fetched_at == fetched_at).then_some(newest)
    }

    fn publish(
        &self,
        commit: String,
        set: CompactSet,
        manifest_sha: Option<&str>,
    ) -> napi::Result<UltracacheConfigurations, String> {
        let start = crate::native::profiler::start();
        let tasks = set.tasks.len() as u32;
        // A page can also describe recorded outputs and other tasks in the workspace.
        // Persist only the strings this snapshot needs for hashing.
        let mut used = vec![false; set.globs.len()];
        for &glob in set.artifacts.keys().flat_map(|a| &a.inputs) {
            used[glob as usize] = true;
        }
        let (version, fetched_at) = self.db.lock().unwrap().transaction_immediate(|conn| {
            let now = current_timestamp_millis();
            // Serialize allocation across processes, including two imports in the same millisecond.
            let fetched_at: i64 = conn.query_row(
                "SELECT MAX(?2, COALESCE(MAX(fetched_at) + 1, 0)) FROM (
                    SELECT MAX(fetched_at) AS fetched_at FROM io_snapshot_versions WHERE commit_sha = ?1
                    UNION ALL SELECT MAX(fetched_at) FROM io_snapshot_compact_versions WHERE commit_sha = ?1)",
                params![commit, now],
                |row| row.get(0),
            )?;
            conn.execute(
                "INSERT INTO io_snapshot_compact_versions (commit_sha, fetched_at, tasks) VALUES (?1, ?2, ?3)",
                params![commit, fetched_at, tasks],
            )?;
            let version = conn.last_insert_rowid();
            if let Some(manifest_sha) = manifest_sha {
                conn.execute(
                    "INSERT INTO io_snapshot_compact_manifests VALUES (?1, ?2)",
                    params![version, manifest_sha],
                )?;
            }
            let mut globs = conn.prepare("INSERT INTO io_snapshot_compact_globs VALUES (?1, ?2, ?3)")?;
            for (id, glob) in set.globs.iter().enumerate() {
                if used[id] {
                    globs.execute(params![version, id as i64, glob.as_ref()])?;
                }
            }
            let mut artifacts = conn.prepare("INSERT INTO io_snapshot_compact_artifacts VALUES (?1, ?2, ?3)")?;
            // Keep the existing artifact rows readable by older Nx versions.
            // Only artifacts with a recorded setting need a companion row.
            let mut settings = conn.prepare("INSERT INTO io_snapshot_compact_artifact_settings VALUES (?1, ?2, ?3)")?;
            for (artifact, id) in &set.artifacts {
                let bytes: Vec<u8> = artifact.inputs.iter().flat_map(|id| id.to_le_bytes()).collect();
                artifacts.execute(params![version, id, bytes])?;
                if let Some(include) = artifact.include_unstable_files {
                    settings.execute(params![version, id, include])?;
                }
            }
            let mut insert_task = conn.prepare("INSERT INTO io_snapshot_compact_tasks VALUES (?1, ?2, ?3)")?;
            for (task, artifact) in &set.tasks {
                insert_task.execute(params![version, task, artifact])?;
            }
            if set.hash_folder_state {
                conn.execute(
                    "INSERT INTO io_snapshot_compact_features VALUES (?1, ?2)",
                    params![version, FOLDER_STATE],
                )?;
            }
            // The clock, not `fetched_at`: a row dated in the future pushes that past now.
            let expired = now - RETENTION_MILLIS;
            for delete in DELETE_EXPIRED {
                conn.execute(delete, [expired])?;
            }
            Ok((version, fetched_at))
        }).map_err(|err| napi::Error::new("WRITE_FAILED".into(), err.to_string()))?;
        crate::native::profiler::record("ultracache::publish", start);
        Ok(UltracacheConfigurations::new(
            UltracacheConfigurationResolution {
                requested_commit: commit,
                fetched_at,
                tasks,
            },
            self.clone(),
            Some(version),
            set.hash_folder_state,
        ))
    }

    fn open(&self, commit: String, fetched_at: Option<i64>) -> Option<UltracacheConfigurations> {
        let (version, fetched_at, tasks, ambiguous, folder_state) = self.db.lock().unwrap().query_row(
            "WITH newest AS (
                SELECT id, fetched_at, tasks FROM (
                    SELECT id, fetched_at, tasks FROM io_snapshot_compact_versions WHERE commit_sha = ?1
                    UNION ALL SELECT NULL, fetched_at, tasks FROM io_snapshot_versions WHERE commit_sha = ?1)
                WHERE ?2 IS NULL OR fetched_at = ?2 ORDER BY fetched_at DESC, id DESC LIMIT 1
             )
             SELECT id, fetched_at, tasks, id IS NOT NULL AND EXISTS (
                SELECT 1 FROM io_snapshot_versions WHERE commit_sha = ?1 AND fetched_at = newest.fetched_at
             ), EXISTS (
                SELECT 1 FROM io_snapshot_compact_features WHERE version = newest.id AND feature = ?3
             ) FROM newest",
            params![commit, fetched_at, FOLDER_STATE],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get::<_, bool>(3)?, row.get::<_, bool>(4)?)),
        ).inspect_err(|err| debug!("ultracache: unreadable configurations for {commit}: {err}")).ok()??;
        // An older writer can still pick its own timestamp. A worker cannot
        // distinguish two versions with the same public pin.
        if ambiguous {
            debug!("ultracache: ambiguous configuration version for {commit} at {fetched_at}");
            return None;
        }
        Some(UltracacheConfigurations::new(
            UltracacheConfigurationResolution {
                requested_commit: commit,
                fetched_at,
                tasks,
            },
            self.clone(),
            version,
            folder_state,
        ))
    }

    pub(super) fn read_entries(
        &self,
        version: Option<i64>,
        resolution: &UltracacheConfigurationResolution,
        task_ids: &[&str],
        cache: &mut EntryCache,
    ) -> Result<()> {
        let ids = Rc::new(
            task_ids
                .iter()
                .map(|id| Value::from(id.to_string()))
                .collect::<Vec<_>>(),
        );
        let Some(version) = version else {
            let rows: Vec<(String, String)> = self.db.lock().unwrap().query_map(
                "SELECT task_id, entry FROM io_snapshot_entries WHERE commit_sha = ?1 AND fetched_at = ?2 AND task_id IN rarray(?3)",
                (&resolution.requested_commit, resolution.fetched_at, ids), |row| Ok((row.get(0)?, row.get(1)?)))?;
            let mut lists = Vec::with_capacity(rows.len());
            for (id, json) in rows {
                let entry: LegacyEntry = serde_json::from_str(&json).with_context(|| {
                    format!("parsing the stored Ultracache configuration of {id}")
                })?;
                let inputs: Vec<u32> = entry
                    .inputs
                    .into_iter()
                    .map(|glob| {
                        if let Some(&index) = cache.legacy_globs.get(glob.as_str()) {
                            return index;
                        }
                        let shared: Arc<str> = glob.into();
                        let index = cache.globs.len() as u32;
                        Arc::make_mut(&mut cache.globs).push(shared.clone());
                        cache.legacy_globs.insert(shared, index);
                        index
                    })
                    .collect();
                lists.push(((id, entry.include_unstable_files), inputs));
            }
            let ranks = text_ranks(&cache.globs, &lists);
            for ((id, include_unstable_files), mut inputs) in lists {
                inputs.sort_unstable_by_key(|&glob| ranks[glob as usize]);
                inputs.dedup();
                cache.tasks.insert(
                    id,
                    Some(RecordedInputs {
                        inputs: inputs.into(),
                        include_unstable_files,
                    }),
                );
            }
            return Ok(());
        };
        let tasks: Vec<(String, u32)> = self.db.lock().unwrap().query_map(
            "SELECT task_id, artifact FROM io_snapshot_compact_tasks WHERE version = ?1 AND task_id IN rarray(?2)",
            (version, ids), |row| Ok((row.get(0)?, row.get(1)?)))?;
        let needed: HashSet<u32> = tasks
            .iter()
            .map(|(_, id)| *id)
            .filter(|id| !cache.artifacts.contains_key(id))
            .collect();
        if !needed.is_empty() {
            let rows: Vec<(u32, Vec<u8>, Option<bool>)> = self.db.lock().unwrap().query_map(
                "SELECT a.id, a.inputs, s.include_unstable_files FROM io_snapshot_compact_artifacts a
                 LEFT JOIN io_snapshot_compact_artifact_settings s ON s.version = a.version AND s.artifact = a.id
                 WHERE a.version = ?1 AND a.id IN rarray(?2)",
                (version, integers(needed.iter().copied())), |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?;
            ensure!(
                rows.len() == needed.len(),
                "missing stored Ultracache artifact"
            );
            let mut glob_ids = hashbrown::HashSet::new();
            let mut artifacts = Vec::with_capacity(rows.len());
            for (id, bytes, include_unstable_files) in rows {
                let (words, trailing) = bytes.as_chunks::<4>();
                ensure!(trailing.is_empty(), "invalid stored Ultracache input ids");
                let inputs: Vec<u32> = words.iter().copied().map(u32::from_le_bytes).collect();
                glob_ids.extend(
                    inputs
                        .iter()
                        .copied()
                        .filter(|g| !cache.glob_ids.contains_key(g)),
                );
                artifacts.push(((id, include_unstable_files), inputs));
            }
            if !glob_ids.is_empty() {
                let rows: Vec<(u32, String)> = self.db.lock().unwrap().query_map(
                    "SELECT id, glob FROM io_snapshot_compact_globs WHERE version = ?1 AND id IN rarray(?2)",
                    (version, integers(glob_ids.iter().copied())), |row| Ok((row.get(0)?, row.get(1)?)))?;
                ensure!(
                    rows.len() == glob_ids.len(),
                    "missing stored Ultracache glob"
                );
                let globs = Arc::make_mut(&mut cache.globs);
                for (id, glob) in rows {
                    cache.glob_ids.insert(id, globs.len() as u32);
                    globs.push(glob.into());
                }
            }
            artifacts.par_iter_mut().for_each(|(_, inputs)| {
                for glob in inputs {
                    *glob = cache.glob_ids[glob];
                }
            });
            let ranks = text_ranks(&cache.globs, &artifacts);
            let lists: Vec<_> = artifacts
                .into_par_iter()
                .map(|((id, include_unstable_files), mut inputs)| {
                    inputs.sort_unstable_by_key(|&glob| ranks[glob as usize]);
                    (
                        id,
                        RecordedInputs {
                            inputs: inputs.into(),
                            include_unstable_files,
                        },
                    )
                })
                .collect();
            cache.artifacts.extend(lists);
        }
        for (id, artifact) in tasks {
            cache
                .tasks
                .insert(id, Some(cache.artifacts[&artifact].clone()));
        }
        Ok(())
    }
}

/// The text-order position of each glob `lists` use, so they sort on integers.
fn text_ranks<K>(globs: &[Arc<str>], lists: &[(K, Vec<u32>)]) -> Vec<u32> {
    const UNUSED: u32 = u32::MAX;
    let mut ranks = vec![UNUSED; globs.len()];
    for &glob in lists.iter().flat_map(|(_, inputs)| inputs) {
        ranks[glob as usize] = 0;
    }
    let mut order: Vec<u32> = (0..globs.len() as u32)
        .filter(|&glob| ranks[glob as usize] != UNUSED)
        .collect();
    order.par_sort_unstable_by(|&a, &b| globs[a as usize].cmp(&globs[b as usize]));
    for (rank, glob) in order.into_iter().enumerate() {
        ranks[glob as usize] = rank as u32;
    }
    ranks
}

#[cfg(test)]
mod tests;
