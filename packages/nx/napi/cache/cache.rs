use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use napi::bindgen_prelude::{Either, External};

use crate::workspace::outputs_tracking::OutputFile;
use nx_core::cache::{cache, max_cache_size};
use nx_core::db::connection::NxDbConnection;

/// What `put` copied into the cache.
#[napi(object)]
pub struct CachedOutputs {
    /// The output entries that exist, as `expand_outputs` finds them.
    pub expanded_outputs: Vec<String>,
    /// Each file copied, stamped as it is in the workspace.
    pub files: Vec<OutputFile>,
    /// Outputs that exist only through a linked directory. When there are
    /// any, nothing is stored and the task is not cached.
    pub outputs_below_a_link: Vec<String>,
}

impl From<cache::CachedOutputs> for CachedOutputs {
    fn from(outputs: cache::CachedOutputs) -> Self {
        Self {
            expanded_outputs: outputs.expanded_outputs,
            files: outputs.files.into_iter().map(Into::into).collect(),
            outputs_below_a_link: outputs.outputs_below_a_link,
        }
    }
}

/// Deletes batch logs by age, then oldest-first while the directory is over
/// budget.
///
/// No database rows: nothing looks a batch log up by key, so a row would be
/// write-only bookkeeping that a hard-killed process could skip, orphaning
/// the file forever. The filesystem cannot drift from itself, and the file
/// is appended to for the life of its batch, so a size recorded anywhere
/// else is wrong until that batch ends.
///
/// The budget is separate from `maxCacheSize` on purpose: these are debug
/// artifacts, and sharing a budget would let one evict a replayable cache
/// entry — trading a rebuild for a text file.
///
/// The age sweep deletes at `BATCH_OUTPUT_MAX_AGE`; the eviction skips
/// anything written within `BATCH_OUTPUT_MIN_EVICTION_AGE`. That is
/// last-write, not creation, so a batch silent through a long quiet phase is
/// not protected.
#[napi]
pub fn sweep_batch_outputs(cache_path: PathBuf) -> anyhow::Result<()> {
    cache::sweep_batch_outputs(cache_path)
}

#[napi(object)]
pub struct TerminalOutputRecord {
    pub hash: String,
    /// Byte length of the terminal output written for this hash, so these
    /// files are counted against `maxCacheSize` like any other cache content.
    pub size: i64,
}

impl From<TerminalOutputRecord> for cache::TerminalOutputRecord {
    fn from(record: TerminalOutputRecord) -> Self {
        Self {
            hash: record.hash,
            size: record.size,
        }
    }
}

#[napi(object)]
pub struct CachedResult {
    pub code: i16,
    pub terminal_output: Option<String>,
    pub outputs_path: String,
    pub size: Option<i64>,
}

impl From<cache::CachedResult> for CachedResult {
    fn from(result: cache::CachedResult) -> Self {
        Self {
            code: result.code,
            terminal_output: result.terminal_output,
            outputs_path: result.outputs_path,
            size: result.size,
        }
    }
}

impl From<CachedResult> for cache::CachedResult {
    fn from(result: CachedResult) -> Self {
        Self {
            code: result.code,
            terminal_output: result.terminal_output,
            outputs_path: result.outputs_path,
            size: result.size,
        }
    }
}

#[napi]
pub struct NxCache {
    pub cache_directory: String,
    inner: cache::NxCache,
}

#[napi]
impl NxCache {
    #[napi(constructor)]
    pub fn new(
        workspace_root: PathBuf,
        cache_path: PathBuf,
        #[napi(ts_arg_type = "ExternalObject<NxDbConnection>")] db_connection: &External<
            Arc<Mutex<NxDbConnection>>,
        >,
        // TODO: this is unused by Nx but still required by Nx Cloud
        link_task_details: Option<bool>,
        max_cache_size: Option<i64>,
    ) -> anyhow::Result<Self> {
        let inner = cache::NxCache::new(
            workspace_root,
            cache_path,
            Arc::clone(db_connection),
            link_task_details,
            max_cache_size,
        )?;
        Ok(Self {
            cache_directory: inner.cache_directory.clone(),
            inner,
        })
    }

    #[napi]
    pub fn get(&self, hash: String) -> anyhow::Result<Option<CachedResult>> {
        Ok(self.inner.get(hash)?.map(Into::into))
    }

    #[napi]
    /// Batch version of get() that fetches multiple cache entries in a single
    /// SQL query and reads terminal output files in parallel via Rayon.
    pub fn get_batch(&self, hashes: Vec<String>) -> anyhow::Result<Vec<Option<CachedResult>>> {
        Ok(self
            .inner
            .get_batch(hashes)?
            .into_iter()
            .map(|result| result.map(Into::into))
            .collect())
    }

    #[napi]
    pub fn put(
        &self,
        hash: String,
        terminal_output: String,
        outputs: Vec<String>,
        code: i16,
    ) -> anyhow::Result<CachedOutputs> {
        Ok(self.inner.put(hash, terminal_output, outputs, code)?.into())
    }

    /// Restores and records a result fetched from a remote cache, returning
    /// its terminal output as stored for replay. Returns `None`, discarding
    /// the artifact, when its outputs hold a link that leaves the workspace.
    #[napi]
    pub fn apply_remote_cache_results(
        &self,
        hash: String,
        result: CachedResult,
        outputs: Option<Vec<String>>,
    ) -> anyhow::Result<Option<String>> {
        self.inner
            .apply_remote_cache_results(hash, result.into(), outputs)
    }

    /// Register terminal outputs that were written without a cache entry —
    /// uncacheable tasks, and cacheable ones run with `--skip-nx-cache`.
    ///
    /// Without a row the file is invisible to `remove_old_cache_records`,
    /// which only ever walks hashes it finds in the database, so these files
    /// would accumulate forever. The row carries `is_cache_entry = FALSE` so it
    /// can never be served as a cache hit.
    ///
    /// On conflict `accessed_at` always moves: the reads filter these rows out,
    /// so they would otherwise age from the first write and be collected out
    /// from under a task that is still being run daily. `size` moves only while
    /// the row is still output-only (`NOT is_cache_entry`), so a task rerun with
    /// a longer log stops undercounting against `maxCacheSize`. `is_cache_entry`
    /// is never touched, and a row that already has artifacts keeps the size
    /// `put` recorded, so a rewrite can neither demote a real entry nor replace
    /// its whole-entry size with the terminal output's.
    #[napi]
    pub fn record_terminal_outputs(
        &self,
        records: Vec<TerminalOutputRecord>,
    ) -> anyhow::Result<()> {
        self.inner
            .record_terminal_outputs(records.into_iter().map(Into::into).collect())
    }

    #[napi]
    pub fn get_task_outputs_path(&self, hash: String) -> String {
        self.inner.get_task_outputs_path(hash)
    }

    /// Keeps `hashes` out of size eviction by every cache on this db until
    /// `holder` unpins them or the pin is a day old, so a remote cache upload
    /// reading `<cacheDir>/<hash>` does not lose it midway. Pinning again
    /// renews the pin.
    #[napi]
    pub fn pin(&self, hashes: Vec<String>, holder: String) -> anyhow::Result<()> {
        self.inner.pin(hashes, holder)
    }

    #[napi]
    pub fn unpin(&self, hashes: Vec<String>, holder: String) -> anyhow::Result<()> {
        self.inner.unpin(hashes, holder)
    }

    #[napi]
    pub fn get_cache_size(&self) -> anyhow::Result<i64> {
        self.inner.get_cache_size()
    }

    /// Restores `outputs`. Returns each file written, stamped as it is now,
    /// when those are all the output files the workspace now holds: every
    /// output a path, and each one that exists replaced from the cache. A
    /// glob or a negation can leave other matching files in place.
    #[napi]
    pub fn copy_files_from_cache(
        &self,
        cached_result: CachedResult,
        outputs: Vec<String>,
    ) -> anyhow::Result<Option<Vec<OutputFile>>> {
        Ok(self
            .inner
            .copy_files_from_cache(cached_result.into(), outputs)?
            .map(|files| files.into_iter().map(Into::into).collect()))
    }

    #[napi]
    pub fn remove_old_cache_records(&self) -> anyhow::Result<()> {
        self.inner.remove_old_cache_records()
    }

    #[napi]
    pub fn check_cache_fs_in_sync(&self) -> anyhow::Result<bool> {
        self.inner.check_cache_fs_in_sync()
    }
}

/// A tenth of the filesystem that holds `cache_path`, asked of that one
/// filesystem through its nearest existing ancestor (the cache directory may
/// not exist yet). Listing every mounted disk instead costs, on macOS, IOKit
/// and CacheDelete round trips per mount on the thread that is about to run
/// tasks, and those stall while disk images attach or detach.
#[napi]
pub fn get_default_max_cache_size(cache_path: PathBuf) -> i64 {
    cache::get_default_max_cache_size(cache_path)
}

/// `parseMaxCacheSize`: a number with an optional unit (KB, MB, GB). A number
/// counts as JS's string for it, as `toString()` makes one
#[napi]
pub fn parse_max_cache_size(max_cache_size: Either<f64, String>) -> napi::Result<f64> {
    let text = match max_cache_size {
        Either::A(n) => nx_js_value::number_to_string(n),
        Either::B(s) => s,
    };
    max_cache_size::parse_max_cache_size(&text).map_err(napi::Error::from_reason)
}
