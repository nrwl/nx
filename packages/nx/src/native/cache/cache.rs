use std::collections::HashMap;
use std::fs::{
    File, create_dir_all, metadata, read_dir, read_to_string, remove_file, rename,
    symlink_metadata, write,
};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::time::{Duration, Instant, SystemTime};
use tracing::{debug, trace};

use fs_extra::remove_items;
use rayon::prelude::*;
use regex::Regex;
use rusqlite::{Connection, OptionalExtension, params, types::Value};

use crate::native::cache::expand_outputs::{
    _expand_outputs, all_literal, ensure_negated_outputs_kept, normalize_outputs,
    outputs_below_a_link,
};
use crate::native::cache::file_ops::{
    copy_and_list, copy_outputs_into_workspace, find_link_leaving_workspace, outputs_to_copy,
    remove_path,
};
use crate::native::db::connection::NxDbConnection;
use crate::native::glob::glob_transform::partition_glob;
use crate::native::pseudo_terminal::strip_queries::strip_queries;
use crate::native::utils::Normalize;
use crate::native::workspace::outputs_tracking::OutputFile;
use napi::bindgen_prelude::External;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, LazyLock, Mutex};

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
    /// The hash already had a stored result, which was kept over this one.
    pub already_stored: bool,
}

/// Each workspace file in `paths` as it is now. Only a regular file, or a
/// link to one, is kept: nothing else is an output file to stamp.
fn stamp_all<'a>(
    workspace_root: &Path,
    paths: impl ParallelIterator<Item = &'a PathBuf>,
) -> Vec<OutputFile> {
    paths
        .filter_map(|path| {
            let relative = path.strip_prefix(workspace_root).ok()?;
            let metadata = std::fs::metadata(path).ok()?;
            metadata
                .is_file()
                .then(|| OutputFile::new(relative.to_normalized_string(), &metadata))
        })
        .collect()
}

/// Batch and run logs older than this are swept. Matches `remove_old_cache_records`.
const LOG_MAX_AGE: Duration = Duration::from_secs(7 * 24 * 60 * 60);
/// Budget for each of `batchOutputs/` and `runOutputs/`, separate from
/// `maxCacheSize`.
const LOG_MAX_BYTES: u64 = 1024 * 1024 * 1024;
/// How recently a log must have been written to count as live.
const LOG_MIN_EVICTION_AGE: Duration = Duration::from_secs(60 * 60);

/// One row per holder of a pin, so one holder's unpin leaves another's in
/// place. Holders that renew their pins keep them; a holder that died stops
/// blocking eviction once its pins pass `PIN_LEASE`.
const PINS_SCHEMA: &str = "CREATE TABLE IF NOT EXISTS cache_pins (
    hash TEXT NOT NULL,
    holder TEXT NOT NULL,
    pinned_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (hash, holder)
);";
/// The oldest `pinned_at` that still holds a pin.
const PIN_LEASE: &str = "datetime('now', '-1 day')";

/// One directory, one file per batch — keyed by the batch rather than a
/// task hash, since one worker produces one log and the hash of any task in
/// it is still preliminary while it runs. Mirrored by
/// `batchOutputPathForKey` in tasks-runner/cache.ts; JS's `BatchProcess` and
/// the native orchestrator's batches both write them.
pub(crate) fn batch_outputs_path(cache_path: &Path) -> PathBuf {
    cache_path.join("batchOutputs")
}

/// Sets this process's run logs apart from those of other runs of a hash.
static RUN_ID: LazyLock<String> = LazyLock::new(|| format!("{:016x}", rand::random::<u64>()));

fn run_outputs_path(cache_path: &Path) -> PathBuf {
    cache_path.join("runOutputs")
}

fn run_output_path(cache_path: &Path, hash: &str) -> PathBuf {
    run_outputs_path(cache_path).join(format!("{hash}-{}", *RUN_ID))
}

/// Where `put` assembles a result before it is published.
fn staged_results_path(cache_path: &Path) -> PathBuf {
    cache_path.join("stagedResults")
}

/// A staged result this old was left by a process that died.
const STAGED_RESULT_MAX_AGE: Duration = Duration::from_secs(24 * 60 * 60);

/// Holds, inside `<cacheDir>/<hash>`, the exit code and the terminal output a
/// hit replays: the code on the first line, then the output. They are part of
/// the directory so that one rename publishes them with the artifacts. It is
/// not an artifact itself, so a restore and `HttpRemoteCache` leave it out.
/// Other remote caches upload the whole directory.
pub(super) const RESULT_FILE: &str = ".nx-task-result";

/// Never writes through a link by that name, which an output may have supplied.
fn write_result(dir: &Path, code: i16, terminal_output: &str) -> std::io::Result<()> {
    let path = dir.join(RESULT_FILE);
    remove_path(&path)?;
    File::create_new(path)?.write_all(format!("{code}\n{terminal_output}").as_bytes())
}

/// A remote artifact may hold a link or a directory by that name.
fn has_result(entry: &Path) -> bool {
    symlink_metadata(entry.join(RESULT_FILE)).is_ok_and(|m| m.is_file())
}

/// `None` for an entry that an Nx version without `RESULT_FILE` stored.
fn read_result(entry: &Path) -> Option<(i16, String)> {
    if !has_result(entry) {
        return None;
    }
    let mut result = read_to_string(entry.join(RESULT_FILE)).ok()?;
    let end_of_code = result.find('\n')?;
    let code = result[..end_of_code].parse().ok()?;
    result.drain(..=end_of_code);
    Some((code, result))
}

/// The output is stored twice: in `RESULT_FILE` and at `terminalOutputs/<hash>`.
fn stored_output_size(terminal_output: &str) -> i64 {
    2 * terminal_output.len() as i64
}

/// Whether the result stored for `hash` is kept over a new one with `code`.
///
/// A failure never replaces a stored result. A success replaces a stored
/// failure, which is a miss without `NX_CACHE_FAILURES`, and a result without a
/// row in this database, which this cache never serves. A directory without an
/// exit code is no result: a remote download that failed leaves one behind.
fn stored_result_outranks(
    conn: &Connection,
    entry: &Path,
    hash: &str,
    code: i16,
) -> rusqlite::Result<bool> {
    if !entry.is_dir() {
        return Ok(false);
    }
    let recorded: Option<i16> = conn
        .query_row(
            "SELECT code FROM cache_outputs WHERE hash = ?1 AND is_cache_entry",
            params![hash],
            |row| row.get(0),
        )
        .optional()?;
    let stored = read_result(entry).map(|(code, _)| code).or(recorded);
    Ok(stored.is_some_and(|stored| code != 0 || (stored == 0 && recorded.is_some())))
}

/// `is_cache_entry` is forced back to TRUE on conflict: an earlier uncacheable
/// run of the same hash (`--skip-nx-cache`) may have left a
/// terminal-output-only row, and this run did write the artifacts.
fn record_entry(conn: &Connection, hash: &str, code: i16, size: i64) -> rusqlite::Result<()> {
    conn.execute(
        "INSERT INTO cache_outputs (hash, code, size, is_cache_entry) VALUES (?1, ?2, ?3, TRUE)
         ON CONFLICT(hash) DO UPDATE SET code = excluded.code, size = excluded.size, is_cache_entry = TRUE, created_at = CURRENT_TIMESTAMP, accessed_at = CURRENT_TIMESTAMP",
        params![hash, code, size],
    )?;
    Ok(())
}

/// Moves `staged` to `entry`, after moving the entry there to `replaced`.
/// Without `replaced`, fails when there is a non-empty one.
fn swap_in(staged: &Path, entry: &Path, replaced: Option<&Path>) -> std::io::Result<()> {
    if let Some(replaced) = replaced {
        rename(entry, replaced)?;
    }
    rename(staged, entry).inspect_err(|_| {
        if let Some(replaced) = replaced {
            let _ = rename(replaced, entry);
        }
    })
}

/// Removes staged results no live process can still be assembling.
fn sweep_staged_results(dir: &Path) {
    if symlink_metadata(dir).map(|m| !m.is_dir()).unwrap_or(true) {
        return;
    }
    let Ok(entries) = read_dir(dir) else { return };
    for entry in entries.flatten() {
        let abandoned = entry
            .metadata()
            .and_then(|m| m.modified())
            .ok()
            .and_then(|modified| modified.elapsed().ok())
            .is_some_and(|age| age > STAGED_RESULT_MAX_AGE);
        if abandoned {
            let _ = remove_items(&[entry.path()]);
        }
    }
}

/// Deletes logs by age, then oldest-first while the directory is over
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
/// The age sweep deletes at `LOG_MAX_AGE`; the eviction skips
/// anything written within `LOG_MIN_EVICTION_AGE`. That is
/// last-write, not creation, so a batch silent through a long quiet phase is
/// not protected.
#[napi]
pub fn sweep_batch_outputs(cache_path: PathBuf) -> anyhow::Result<()> {
    sweep_logs(
        &batch_outputs_path(&cache_path),
        SystemTime::now(),
        LOG_MAX_AGE,
        LOG_MAX_BYTES,
        LOG_MIN_EVICTION_AGE,
    )
}

/// The sweep proper, with its thresholds as parameters. Split out so tests can
/// drive the eviction path without writing a gigabyte, and pin the age window
/// without waiting a week.
fn sweep_logs(
    dir: &Path,
    now: SystemTime,
    max_age: Duration,
    max_bytes: u64,
    min_eviction_age: Duration,
) -> anyhow::Result<()> {
    // `read_dir` opens through `opendir(2)`, which follows a symlink on the
    // directory itself - so without this a `batchOutputs` symlinked elsewhere
    // would have that directory's aged files deleted instead. The per-entry
    // handling below already refuses to follow a link; this is the one hop it
    // cannot see. `~/.nx` is writable by anything sharing our uid, which is why
    // `probeWritable` opens with `wx` for the same reason.
    if symlink_metadata(dir).map(|m| !m.is_dir()).unwrap_or(true) {
        return Ok(());
    }

    let entries = match read_dir(dir) {
        Ok(entries) => entries,
        // Nothing has written a log here yet.
        Err(_) => return Ok(()),
    };

    let mut files: Vec<(PathBuf, u64, SystemTime)> = Vec::new();
    for entry in entries.flatten() {
        // From the dirent, so a symlink is neither followed for its age nor
        // counted as a file.
        if !entry.file_type().map(|t| t.is_file()).unwrap_or(false) {
            continue;
        }
        let path = entry.path();
        let Ok(metadata) = entry.metadata() else {
            continue;
        };
        let Ok(modified) = metadata.modified() else {
            continue;
        };
        let age = now.duration_since(modified).unwrap_or(Duration::ZERO);
        if age > max_age {
            // Racing another Nx process sweeping the same directory is fine.
            let _ = remove_file(&path);
            continue;
        }
        files.push((path, metadata.len(), modified));
    }

    let mut total: u64 = files.iter().map(|(_, size, _)| size).sum();
    if total <= max_bytes {
        return Ok(());
    }

    // Never evict a log young enough to belong to a batch or run that is still
    // going, possibly in another Nx process. Going over budget recovers on
    // the next sweep; deleting a live batch's only log does not.
    files.retain(|(_, _, modified)| {
        now.duration_since(*modified).unwrap_or(Duration::ZERO) > min_eviction_age
    });
    files.sort_by_key(|(_, _, modified)| *modified);
    for (path, size, _) in files {
        if total <= max_bytes {
            break;
        }
        if remove_file(&path).is_ok() {
            total = total.saturating_sub(size);
        }
    }
    Ok(())
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct TerminalOutputRecord {
    pub hash: String,
    /// Byte length of the terminal output written for this hash, so these
    /// files are counted against `maxCacheSize` like any other cache content.
    pub size: i64,
}

#[napi(object)]
#[derive(Default, Clone, Debug)]
pub struct CachedResult {
    pub code: i16,
    pub terminal_output: Option<String>,
    pub outputs_path: String,
    pub size: Option<i64>,
}

pub struct CacheRestore {
    pub cached_result: CachedResult,
    pub outputs: Vec<String>,
}

/// The literal directory each written output sits under
fn output_roots(workspace_root: &Path, outputs: &[String]) -> anyhow::Result<Vec<String>> {
    Ok(normalize_outputs(workspace_root, outputs.to_vec())?
        .into_iter()
        .filter(|o| !o.starts_with('!'))
        .map(|o| partition_glob(&o).0)
        .collect())
}

/// Whether one entry's root is, or sits inside, another entry's
fn outputs_overlap(roots: &[Vec<String>]) -> bool {
    let mut owner: HashMap<&str, usize> = HashMap::new();
    for (i, entry) in roots.iter().enumerate() {
        for root in entry {
            if *owner.entry(root.as_str()).or_insert(i) != i {
                return true;
            }
        }
    }
    owner.iter().any(|(root, &i)| {
        Path::new(root)
            .ancestors()
            .skip(1)
            .filter_map(|a| a.to_str())
            .any(|a| owner.get(a).is_some_and(|&j| j != i))
    })
}

#[napi]
#[derive(Clone)]
pub struct NxCache {
    pub cache_directory: String,
    workspace_root: PathBuf,
    cache_path: PathBuf,
    db: Arc<Mutex<NxDbConnection>>,
    link_task_details: bool,
    max_cache_size: i64,
    /// Bytes that can still be recorded before the cache could pass
    /// `max_cache_size`, as last measured. Starts at zero, so the first record
    /// measures. Shared by clones, as they share the db.
    headroom: Arc<AtomicI64>,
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
        create_dir_all(&cache_path)?;
        create_dir_all(cache_path.join("terminalOutputs"))?;
        create_dir_all(run_outputs_path(&cache_path))?;

        let max_cache_size = max_cache_size.unwrap_or(0);

        let r = Self {
            db: Arc::clone(db_connection),
            workspace_root,
            cache_directory: cache_path.to_normalized_string(),
            cache_path,
            link_task_details: link_task_details.unwrap_or(true),
            max_cache_size,
            headroom: Arc::new(AtomicI64::new(0)),
        };

        r.setup()?;

        Ok(r)
    }

    fn setup(&self) -> anyhow::Result<()> {
        // `is_cache_entry` distinguishes a real cache entry, which owns a
        // `<cacheDir>/<hash>` directory, from a row that exists only so the
        // terminal output of an uncacheable run is reachable by the GC. Only
        // the former may be served as a cache hit, and only while that directory
        // exists — see `get`/`fetch_cache_rows` and `build_cached_result`.
        let query = if self.link_task_details {
            "CREATE TABLE IF NOT EXISTS cache_outputs (
                hash    TEXT PRIMARY KEY NOT NULL,
                code   INTEGER NOT NULL,
                size   INTEGER NOT NULL,
                is_cache_entry BOOLEAN NOT NULL DEFAULT TRUE CHECK (is_cache_entry IN (0, 1)),
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                accessed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                FOREIGN KEY (hash) REFERENCES task_details (hash)
            );
            "
        } else {
            "CREATE TABLE IF NOT EXISTS cache_outputs (
                hash    TEXT PRIMARY KEY NOT NULL,
                code   INTEGER NOT NULL,
                size   INTEGER NOT NULL,
                is_cache_entry BOOLEAN NOT NULL DEFAULT TRUE CHECK (is_cache_entry IN (0, 1)),
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                accessed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
            "
        };

        self.db
            .lock()
            .unwrap()
            .execute_batch(&format!("{query}{PINS_SCHEMA}"))
            .map_err(anyhow::Error::from)?;
        Ok(())
    }

    #[napi]
    pub fn get(&self, hash: String) -> anyhow::Result<Option<CachedResult>> {
        let start = Instant::now();
        trace!("GET {}", &hash);

        // Direct primary-key lookup — cheaper per call than routing through
        // fetch_cache_rows() + rarray for a single hash.
        let row_data: Option<(i16, i64)> = self
            .db
            .lock()
            .unwrap()
            .query_row(
                "UPDATE cache_outputs
                    SET accessed_at = CURRENT_TIMESTAMP
                    WHERE hash = ?1 AND is_cache_entry
                    RETURNING code, size",
                params![hash],
                |row| Ok((row.get::<_, i16>(0)?, row.get::<_, i64>(1)?)),
            )
            .map_err(|e| anyhow::anyhow!("Unable to get {}: {:?}", &hash, e))?;

        // Terminal output file read happens AFTER the lock is released.
        let result = row_data.and_then(|(code, size)| self.build_cached_result(&hash, code, size));
        if row_data.is_some() && result.is_none() {
            self.demote_stale_cache_records(std::slice::from_ref(&hash));
        }

        trace!("GET {} {:?}", &hash, start.elapsed());
        Ok(result)
    }

    #[napi]
    /// Batch version of get() that fetches multiple cache entries in a single
    /// SQL query and reads terminal output files in parallel via Rayon.
    pub fn get_batch(&self, hashes: Vec<String>) -> anyhow::Result<Vec<Option<CachedResult>>> {
        let start = Instant::now();
        if hashes.is_empty() {
            return Ok(vec![]);
        }

        // 1. One SQL round-trip: look up every hash and bump accessed_at.
        let rows = self.fetch_cache_rows(&hashes)?;

        // 2. For each requested hash, read its terminal output file in
        //    parallel. Misses stay as None so callers can correlate by index.
        let results: Vec<Option<CachedResult>> = hashes
            .par_iter()
            .map(|hash| {
                rows.get(hash)
                    .and_then(|&(code, size)| self.build_cached_result(hash, code, size))
            })
            .collect();

        // 3. A row whose artifacts are gone is a miss above; demote those rows
        //    in one transaction rather than from inside the parallel map.
        let stale: Vec<String> = hashes
            .iter()
            .zip(&results)
            .filter(|(hash, result)| result.is_none() && rows.contains_key(*hash))
            .map(|(hash, _)| hash.clone())
            .collect();
        if !stale.is_empty() {
            self.demote_stale_cache_records(&stale);
        }

        trace!("GET_BATCH {} hashes {:?}", hashes.len(), start.elapsed());
        Ok(results)
    }

    /// Runs one `UPDATE ... RETURNING` across every requested hash and
    /// returns the matching rows keyed by hash.
    ///
    /// Uses `rarray` to bind the whole Vec as a single parameter so the SQL
    /// text is constant regardless of batch size — the prepared-statement
    /// cache hits forever and we sidestep SQLite's per-statement parameter
    /// cap.
    fn fetch_cache_rows(&self, hashes: &[String]) -> anyhow::Result<HashMap<String, (i16, i64)>> {
        let values = Rc::new(
            hashes
                .iter()
                .map(|h| Value::from(h.clone()))
                .collect::<Vec<Value>>(),
        );

        // Route through NxDbConnection::query_map so the whole prepare +
        // query is wrapped in the busy-retry logic, matching the
        // single-task cache.get() path. Otherwise a brief SQLite write
        // lock from another Nx process would surface DatabaseBusy and
        // fail the whole run.
        let rows = self
            .db
            .lock()
            .unwrap()
            .query_map(
                "UPDATE cache_outputs SET accessed_at = CURRENT_TIMESTAMP
                 WHERE hash IN rarray(?1) AND is_cache_entry
                 RETURNING hash, code, size",
                [values],
                |row| {
                    let hash: String = row.get(0)?;
                    let code: i16 = row.get(1)?;
                    let size: i64 = row.get(2)?;
                    Ok((hash, (code, size)))
                },
            )?
            .into_iter()
            .collect();
        Ok(rows)
    }

    /// A cache row can outlive its artifact directory. Serving it as a hit
    /// would skip the task without restoring its outputs.
    fn build_cached_result(&self, hash: &str, code: i16, size: i64) -> Option<CachedResult> {
        let outputs_path = self.cache_path.join(hash);
        if !outputs_path.is_dir() {
            debug!(
                "Cache record {} has no artifacts at {:?}, treating as a miss",
                hash, &outputs_path
            );
            return None;
        }
        let latest_output = read_to_string(self.get_task_outputs_path_internal(hash)).ok();
        let (code, terminal_output) = match read_result(&outputs_path) {
            Some((code, stored)) => {
                // A later run of the hash left its own output there.
                if latest_output.as_ref() != Some(&stored)
                    && let Err(e) = self.write_latest_output(hash, &stored)
                {
                    debug!("Unable to put back the terminal output of {hash}: {e}");
                }
                (code, stored)
            }
            None => (code, latest_output.unwrap_or_default()),
        };
        Some(CachedResult {
            code,
            terminal_output: Some(terminal_output),
            outputs_path: outputs_path.to_normalized_string(),
            size: Some(size),
        })
    }

    /// Stores a result. One already stored for `hash` is kept, unless this one
    /// is a success and that one is a failure or has no row in this database.
    /// Either way this run's terminal output becomes `terminalOutputs/<hash>`.
    #[napi]
    pub fn put(
        &self,
        hash: String,
        terminal_output: String,
        outputs: Vec<String>,
        code: i16,
    ) -> anyhow::Result<CachedOutputs> {
        let start = Instant::now();
        trace!("PUT {}", &hash);
        write(run_output_path(&self.cache_path, &hash), &terminal_output)?;
        let output_size = terminal_output.len() as i64;
        let normalized = normalize_outputs(&self.workspace_root, outputs)?;

        let entry = self.cache_path.join(&hash);
        let outranked = self
            .db
            .lock()
            .unwrap()
            .transaction(|conn| stored_result_outranks(conn, &entry, &hash, code))?;
        if outranked {
            return self.keep_stored_result(hash, output_size, normalized);
        }

        let linked = outputs_below_a_link(&self.workspace_root, &normalized);
        if !linked.is_empty() {
            debug!("PUT {} skipped, outputs below a link: {:?}", &hash, linked);
            self.record_terminal_outputs(vec![TerminalOutputRecord {
                hash,
                size: output_size,
            }])?;
            return Ok(CachedOutputs {
                expanded_outputs: vec![],
                files: vec![],
                outputs_below_a_link: linked,
                already_stored: false,
            });
        }

        let staging = self.staging_path(&hash);
        let stored =
            self.stage_and_publish(&staging, &hash, code, &terminal_output, normalized.clone());
        // Also holds the entry this one replaced, if any.
        let _ = remove_items(&[&staging]);
        let Some((expanded_outputs, written)) = stored? else {
            return self.keep_stored_result(hash, output_size, normalized);
        };
        // The result is stored, so from here on nothing may fail the `put`: a
        // retry would take the entry for another run's and skip the upload.
        if let Err(e) = self.settle_run_output(&hash) {
            debug!("Unable to move the output of {hash}: {e}");
        }
        debug!("PUT {} {:?}", &hash, start.elapsed());

        let span = crate::native::profiler::start();
        let files = stamp_all(&self.workspace_root, written.par_iter());
        crate::native::profiler::record("cache::put:stamp", span);
        crate::native::profiler::record("cache::put", Some(start));
        Ok(CachedOutputs {
            expanded_outputs,
            files,
            outputs_below_a_link: vec![],
            already_stored: false,
        })
    }

    fn staging_path(&self, hash: &str) -> PathBuf {
        staged_results_path(&self.cache_path).join(format!("{hash}-{:016x}", rand::random::<u64>()))
    }

    /// Copies the outputs into `staging` and publishes them as the entry for
    /// `hash`. Returns the expanded outputs and the workspace files copied, or
    /// `None` when another run stored a result in the meantime.
    fn stage_and_publish(
        &self,
        staging: &Path,
        hash: &str,
        code: i16,
        terminal_output: &str,
        outputs: Vec<String>,
    ) -> anyhow::Result<Option<(Vec<String>, Vec<PathBuf>)>> {
        let span = crate::native::profiler::start();
        let staged = staging.join("new");
        create_dir_all(&staged)?;
        let mut total_size = stored_output_size(terminal_output);
        let expanded_outputs = _expand_outputs(&self.workspace_root, outputs)?;
        trace!("Successfully expanded {} outputs", expanded_outputs.len());
        crate::native::profiler::record("cache::put:expand", span);

        let span = crate::native::profiler::start();
        let mut written = vec![];
        for expanded_output in outputs_to_copy(&self.workspace_root, &expanded_outputs) {
            let source = self.workspace_root.join(expanded_output);
            if source.exists() {
                let (copied_size, wrote) =
                    copy_and_list(&source, &staged.join(expanded_output), None)?;
                written.extend(wrote.into_iter().map(|(source, _)| source));
                total_size += copied_size;
                trace!("Copied {} ({} bytes)", expanded_output, copied_size);
            }
        }
        write_result(&staged, code, terminal_output)?;
        crate::native::profiler::record("cache::put:copy", span);

        let span = crate::native::profiler::start();
        let published = self.publish(&staged, &staging.join("replaced"), hash, code, total_size)?;
        crate::native::profiler::record("cache::put:record", span);
        Ok(published.then_some((expanded_outputs, written)))
    }

    /// Makes `staged` the entry for `hash` and records it, unless a stored
    /// result outranks it. Caches that share this database publish one at a
    /// time. When one that does not adds an entry after the check, the rename
    /// fails and the caller's retry sees that entry.
    fn publish(
        &self,
        staged: &Path,
        replaced: &Path,
        hash: &str,
        code: i16,
        size: i64,
    ) -> anyhow::Result<bool> {
        let entry = self.cache_path.join(hash);
        let published = self.db.lock().unwrap().transaction_immediate(|conn| {
            // Gone when a busy database makes the transaction run again.
            if staged.exists() {
                let replaced = entry.exists().then_some(replaced);
                if stored_result_outranks(conn, &entry, hash, code)? {
                    return Ok(Ok(false));
                }
                if let Err(e) = swap_in(staged, &entry, replaced) {
                    return Ok(Err(e));
                }
            }
            record_entry(conn, hash, code, size)?;
            Ok(Ok(true))
        })??;
        // Not returned, since the result is stored.
        if published && let Err(e) = self.count_recorded_bytes(size) {
            debug!("Unable to evict cache entries after storing {hash}: {e}");
        }
        Ok(published)
    }

    fn keep_stored_result(
        &self,
        hash: String,
        output_size: i64,
        outputs: Vec<String>,
    ) -> anyhow::Result<CachedOutputs> {
        debug!("PUT {} skipped, a result is already stored", &hash);
        self.record_terminal_outputs(vec![TerminalOutputRecord {
            hash,
            size: output_size,
        }])?;
        Ok(CachedOutputs {
            expanded_outputs: _expand_outputs(&self.workspace_root, outputs)?,
            files: vec![],
            outputs_below_a_link: vec![],
            already_stored: true,
        })
    }

    /// Makes this run's terminal output the latest one for `hash`. A rename, so
    /// no reader or other run of the hash sees part of it.
    fn settle_run_output(&self, hash: &str) -> std::io::Result<()> {
        rename(
            run_output_path(&self.cache_path, hash),
            self.get_task_outputs_path_internal(hash),
        )
    }

    fn write_latest_output(&self, hash: &str, terminal_output: &str) -> std::io::Result<()> {
        write(run_output_path(&self.cache_path, hash), terminal_output)?;
        self.settle_run_output(hash)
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
        trace!(
            "applying remote cache results: {:?} ({})",
            &hash, &result.outputs_path
        );
        let terminal_output = String::from_utf8_lossy(&strip_queries(
            result.terminal_output.as_deref().unwrap_or("").as_bytes(),
        ))
        .into_owned();
        let mut size = stored_output_size(&terminal_output);
        if let Some(outputs) = outputs.filter(|outputs| !outputs.is_empty()) {
            let outputs_path = Path::new(&result.outputs_path);
            let normalized = normalize_outputs(&self.workspace_root, outputs.clone())?;
            if let Some(link) = find_link_leaving_workspace(outputs_path, &normalized)? {
                debug!("Discarding remote cache artifact {}: {:?}", &hash, link);
                remove_items(&[self.cache_path.join(&hash)])?;
                return Ok(None);
            }
            if result.code == 0 {
                size += try_and_retry(|| self.restore(result.clone(), outputs.clone()))?.0;
            }
        }
        if self.cache_path.join(&hash).is_dir() {
            self.add_result(&hash, result.code, &terminal_output)?;
        }
        self.write_latest_output(&hash, &terminal_output)?;
        self.record_to_cache(&hash, result.code, size)?;
        Ok(Some(terminal_output))
    }

    /// Register terminal outputs that were written without a cache entry —
    /// uncacheable tasks, and cacheable ones run with `--skip-nx-cache`.
    ///
    /// Each run's own file moves to `terminalOutputs/<hash>`. A stored result
    /// replays the output in its `RESULT_FILE`, so this never changes it.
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
        if records.is_empty() {
            return Ok(());
        }
        trace!("RECORD_TERMINAL_OUTPUTS {}", records.len());

        let recorded_bytes = {
            let mut db = self.db.lock().unwrap();
            db.transaction_immediate(|conn| {
                let mut recorded_bytes = 0;
                for record in records.iter() {
                    if let Err(e) = self.keep_replayed_output(conn, &record.hash)? {
                        // The later output would replace the only copy.
                        debug!("Unable to keep the output of {}: {}", record.hash, e);
                    } else if let Err(e) = self.settle_run_output(&record.hash)
                        && e.kind() != std::io::ErrorKind::NotFound
                    {
                        debug!("Unable to move the output of {}: {}", record.hash, e);
                    }
                    // `code` is meaningless for a row that can't be replayed;
                    // the reads all filter it out before it could be read.
                    conn.execute(
                        // `size` is refreshed only for a row that is still
                        // output-only: a task rerun with a longer log would
                        // otherwise keep its first size forever and undercount
                        // against maxCacheSize. The size of a row with artifacts
                        // covers the whole entry.
                        "INSERT INTO cache_outputs (hash, code, size, is_cache_entry)
                         VALUES (?1, 0, ?2, FALSE)
                         ON CONFLICT(hash) DO UPDATE SET
                             accessed_at = CURRENT_TIMESTAMP,
                             size = CASE WHEN NOT is_cache_entry THEN excluded.size ELSE size END",
                        params![record.hash, record.size],
                    )?;
                    recorded_bytes += record.size;
                }
                Ok(recorded_bytes)
            })?
        };

        self.count_recorded_bytes(recorded_bytes)
    }

    /// An Nx version without `RESULT_FILE` stored the output to replay only at
    /// `terminalOutputs/<hash>`. Copies it into the entry before a later run's
    /// output takes that path.
    fn keep_replayed_output(
        &self,
        conn: &Connection,
        hash: &str,
    ) -> rusqlite::Result<std::io::Result<()>> {
        let entry = self.cache_path.join(hash);
        if !entry.is_dir() || has_result(&entry) {
            return Ok(Ok(()));
        }
        let code: Option<i16> = conn
            .query_row(
                "SELECT code FROM cache_outputs WHERE hash = ?1 AND is_cache_entry",
                params![hash],
                |row| row.get(0),
            )
            .optional()?;
        let Some(code) = code else {
            return Ok(Ok(()));
        };
        // A hit on an entry whose output is gone replays nothing.
        let output = read_to_string(self.get_task_outputs_path_internal(hash)).unwrap_or_default();
        Ok(self.add_result(hash, code, &output))
    }

    /// Adds `RESULT_FILE` to an entry already in place. A rename, so no reader
    /// sees part of it. Whatever an artifact supplied by that name goes first,
    /// since a rename keeps its spelling on a case-insensitive filesystem.
    fn add_result(&self, hash: &str, code: i16, terminal_output: &str) -> std::io::Result<()> {
        let result = self.cache_path.join(hash).join(RESULT_FILE);
        let staging = self.staging_path(hash);
        create_dir_all(&staging)?;
        let added = write_result(&staging, code, terminal_output).and_then(|()| {
            remove_path(&result)?;
            rename(staging.join(RESULT_FILE), &result)
        });
        let _ = remove_items(&[&staging]);
        added
    }

    fn get_task_outputs_path_internal(&self, hash: &str) -> PathBuf {
        self.cache_path.join("terminalOutputs").join(hash)
    }

    #[napi]
    pub fn get_task_outputs_path(&self, hash: String) -> String {
        self.get_task_outputs_path_internal(&hash)
            .to_normalized_string()
    }

    /// Where a run writes its terminal output until `put` or
    /// `record_terminal_outputs` moves it to `terminalOutputs/<hash>`.
    #[napi]
    pub fn get_run_output_path(&self, hash: String) -> String {
        run_output_path(&self.cache_path, &hash).to_normalized_string()
    }

    fn record_to_cache(&self, hash: &str, code: i16, size: i64) -> anyhow::Result<()> {
        trace!("Recording to cache: {}, {}, {}", hash, code, size);
        self.db
            .lock()
            .unwrap()
            .transaction_immediate(|conn| record_entry(conn, hash, code, size))?;
        self.count_recorded_bytes(size)
    }

    /// Measures the cache only once `size` more bytes could carry it past
    /// `max_cache_size`.
    fn count_recorded_bytes(&self, size: i64) -> anyhow::Result<()> {
        if self.max_cache_size == 0 {
            return Ok(());
        }
        if self.headroom.fetch_sub(size, Ordering::Relaxed) - size > 0 {
            return Ok(());
        }
        self.ensure_cache_size_within_limit()
    }

    /// Keeps `hashes` out of size eviction by every cache on this db until
    /// `holder` unpins them or the pin is a day old, so a remote cache upload
    /// reading `<cacheDir>/<hash>` does not lose it midway. Pinning again
    /// renews the pin.
    #[napi]
    pub fn pin(&self, hashes: Vec<String>, holder: String) -> anyhow::Result<()> {
        self.db.lock().unwrap().transaction(|conn| {
            let mut insert = conn.prepare(
                "INSERT INTO cache_pins (hash, holder) VALUES (?1, ?2)
                 ON CONFLICT(hash, holder) DO UPDATE SET pinned_at = CURRENT_TIMESTAMP",
            )?;
            for hash in &hashes {
                insert.execute(params![hash, holder])?;
            }
            Ok(())
        })
    }

    #[napi]
    pub fn unpin(&self, hashes: Vec<String>, holder: String) -> anyhow::Result<()> {
        self.db.lock().unwrap().transaction(|conn| {
            let mut delete =
                conn.prepare("DELETE FROM cache_pins WHERE hash = ?1 AND holder = ?2")?;
            for hash in &hashes {
                delete.execute(params![hash, holder])?;
            }
            Ok(())
        })
    }

    #[napi]
    pub fn get_cache_size(&self) -> anyhow::Result<i64> {
        self.db
            .lock()
            .unwrap()
            .query_row("SELECT SUM(size) FROM cache_outputs", [], |row| {
                row.get::<_, Option<i64>>(0)
                    // If there are no cache entries, the result is
                    // a single row with a NULL value. This would look like:
                    // Ok(None). We need to convert this to Ok(0).
                    .transpose()
                    .unwrap_or(Ok(0))
            })
            // The query_row returns an Result<Option<T>> to account for
            // a query that returned no rows. This isn't possible when using
            // SUM, so we can safely unwrap the Option, but need to transpose
            // to access it. The result represents a db error or mapping error.
            .transpose()
            .unwrap_or(Ok(0))
    }

    fn ensure_cache_size_within_limit(&self) -> anyhow::Result<()> {
        // 0 is equivalent to being unlimited.
        if self.max_cache_size == 0 {
            return Ok(());
        }
        let user_specified_max_cache_size = self.max_cache_size;
        let buffer_amount = (0.1 * user_specified_max_cache_size as f64) as i64;
        let target_cache_size = user_specified_max_cache_size - buffer_amount;

        let span = crate::native::profiler::start();
        let cache_size = self.get_cache_size()?;
        crate::native::profiler::record("cache::put:get_cache_size", span);
        if cache_size <= user_specified_max_cache_size {
            self.headroom.store(
                user_specified_max_cache_size - cache_size,
                Ordering::Relaxed,
            );
            return Ok(());
        }
        let mut db = self.db.lock().unwrap();
        loop {
            // Size, batch and delete under one write lock, so caches sharing the
            // db never choose the same entries or count space another freed.
            let (evicted, cache_size) = db.transaction_immediate(|conn| {
                let mut cache_size: i64 = conn.query_row(
                    "SELECT COALESCE(SUM(size), 0) FROM cache_outputs",
                    [],
                    |r| r.get(0),
                )?;
                let mut evicted = Vec::new();
                if cache_size <= target_cache_size {
                    return Ok((evicted, cache_size));
                }
                let oldest = conn
                    .prepare(
                        &format!(
                            "SELECT hash, size FROM cache_outputs
                             WHERE hash NOT IN (SELECT hash FROM cache_pins WHERE pinned_at > {PIN_LEASE})
                             ORDER BY accessed_at ASC LIMIT 100"
                        ),
                    )?
                    .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                for (hash, size) in oldest {
                    cache_size -= size;
                    evicted.push(hash);
                    if cache_size <= target_cache_size {
                        break;
                    }
                }
                for hash in &evicted {
                    conn.execute("DELETE FROM cache_outputs WHERE hash = ?1", params![hash])?;
                }
                Ok((evicted, cache_size))
            })?;
            if evicted.is_empty() {
                self.headroom.store(
                    user_specified_max_cache_size - cache_size,
                    Ordering::Relaxed,
                );
                break;
            }
            // Both paths, matching remove_old_cache_records. Dropping the row
            // without the terminal output file would strand that file with
            // nothing left to point the GC at it.
            for hash in &evicted {
                remove_items(&[
                    self.cache_path.join(hash),
                    self.get_task_outputs_path_internal(hash),
                ])?;
            }
        }
        Ok(())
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
        Ok(self.restore(cached_result, outputs)?.1)
    }

    /// `copy_files_from_cache` for many tasks, in parallel unless their
    /// outputs overlap; then in order, so the last one wins as before.
    pub fn copy_files_from_cache_batch(
        &self,
        entries: Vec<CacheRestore>,
    ) -> anyhow::Result<Vec<Option<Vec<OutputFile>>>> {
        let start = crate::native::profiler::start();
        let roots = entries
            .iter()
            .map(|e| output_roots(&self.workspace_root, &e.outputs))
            .collect::<anyhow::Result<Vec<_>>>()?;
        let restore = |e: CacheRestore| Ok(self.restore(e.cached_result, e.outputs)?.1);
        let files = if outputs_overlap(&roots) {
            entries.into_iter().map(restore).collect()
        } else {
            super::file_ops::in_copy_pool(|| entries.into_par_iter().map(restore).collect())
        };
        crate::native::profiler::record("cache::copy_files_from_cache_batch", start);
        files
    }

    /// The bytes restored, and the files written when they are all of them.
    fn restore(
        &self,
        cached_result: CachedResult,
        outputs: Vec<String>,
    ) -> anyhow::Result<(i64, Option<Vec<OutputFile>>)> {
        let restore_start = crate::native::profiler::start();
        let outputs_path = Path::new(&cached_result.outputs_path);

        let outputs = normalize_outputs(&self.workspace_root, outputs)?;
        let literal = all_literal(&outputs);
        let mut expanded_outputs = _expand_outputs(outputs_path, outputs.clone())?;
        expanded_outputs.retain(|output| {
            let output = Path::new(output);
            output.strip_prefix(".").unwrap_or(output) != Path::new(RESULT_FILE)
        });
        ensure_negated_outputs_kept(&self.workspace_root, &outputs, &expanded_outputs)?;

        if expanded_outputs.is_empty() {
            crate::native::profiler::record("cache::copy_files_from_cache", restore_start);
            // Nothing was copied, so the workspace may still hold output files
            // this call never looked at. `None` keeps the caller globbing.
            return Ok((0, None));
        }

        trace!(
            "Restoring {} outputs from cache {:?} -> {:?}",
            expanded_outputs.len(),
            &outputs_path,
            &self.workspace_root
        );
        let (size, written) = copy_outputs_into_workspace(
            &self.workspace_root,
            outputs_path,
            &outputs,
            &expanded_outputs,
        )?;
        // Stamped once the copy is done: a link can be written before the
        // file it points to.
        let files = stamp_all(
            &self.workspace_root,
            written.par_iter().map(|(_, dest)| dest),
        );
        let exact = literal && {
            let mut restored = expanded_outputs;
            let mut present = _expand_outputs(&self.workspace_root, outputs)?;
            restored.sort();
            present.sort();
            restored == present
        };
        crate::native::profiler::record("cache::copy_files_from_cache", restore_start);
        Ok((size, exact.then_some(files)))
    }

    #[napi]
    pub fn remove_old_cache_records(&self) -> anyhow::Result<()> {
        let outdated_cache = self
            .db
            .lock()
            .unwrap()
            .prepare(
                "DELETE FROM cache_outputs WHERE accessed_at < datetime('now', '-7 days') RETURNING hash",
            )?
            .query_map(params![], |row| {
                let hash: String = row.get(0)?;

                Ok(vec![
                    self.cache_path.join(&hash),
                    self.get_task_outputs_path_internal(&hash),
                ])
            })?
            .filter_map(anyhow::Result::ok)
            .flatten()
            .collect::<Vec<_>>();

        remove_items(&outdated_cache)?;
        sweep_logs(
            &run_outputs_path(&self.cache_path),
            SystemTime::now(),
            LOG_MAX_AGE,
            LOG_MAX_BYTES,
            LOG_MIN_EVICTION_AGE,
        )?;
        sweep_staged_results(&staged_results_path(&self.cache_path));
        self.db.lock().unwrap().execute(
            &format!("DELETE FROM cache_pins WHERE pinned_at <= {PIN_LEASE}"),
            [],
        )?;

        // Whatever the headroom says, since other processes sharing the cache
        // write without moving it.
        self.ensure_cache_size_within_limit()
    }

    /// Stop counting a row whose `<cacheDir>/<hash>` directory is gone as a
    /// cache entry: `is_cache_entry` becomes FALSE and `size` the bytes of the
    /// terminal output it still owns, which `remove_old_cache_records` collects
    /// as for any output-only row. Nothing is deleted.
    ///
    /// The directory is checked again inside an immediate transaction: `put`
    /// renames it into place and writes the row in one of its own, so a
    /// directory still missing here is not one a concurrent `put` has just
    /// finished. Errors are logged, not returned;
    /// the lookup has already reported the miss.
    fn demote_stale_cache_records(&self, hashes: &[String]) {
        trace!("Demoting {} cache records without artifacts", hashes.len());
        let mut db = self.db.lock().unwrap();
        let outcome = db.transaction_immediate(|conn| {
            for hash in hashes {
                if self.cache_path.join(hash).is_dir() {
                    continue;
                }
                let terminal_output_size = metadata(self.get_task_outputs_path_internal(hash))
                    .map(|m| m.len() as i64)
                    .unwrap_or(0);
                conn.execute(
                    "UPDATE cache_outputs SET is_cache_entry = FALSE, size = ?2
                     WHERE hash = ?1 AND is_cache_entry",
                    params![hash, terminal_output_size],
                )?;
            }
            Ok(())
        });
        if let Err(e) = outcome {
            debug!("Unable to demote cache records without artifacts: {e:?}");
        }
    }

    #[napi]
    pub fn check_cache_fs_in_sync(&self) -> anyhow::Result<bool> {
        // Checks that the number of cache records in the database
        // matches the number of cache directories on the filesystem.
        // If they don't match, it means that the cache is out of sync.
        let cache_records_exist = self
            .db
            .lock()
            .unwrap()
            .query_row(
                // Only real cache entries own a `<hash>` directory, so only
                // those can be out of sync with the filesystem.
                "SELECT EXISTS (SELECT 1 FROM cache_outputs WHERE is_cache_entry)",
                [],
                |row| {
                    let exists: bool = row.get(0)?;
                    Ok(exists)
                },
            )?
            .unwrap_or(false);

        if !cache_records_exist {
            let hash_regex = Regex::new(r"^\d+$").expect("Hash regex is invalid");
            let fs_entries = std::fs::read_dir(&self.cache_path).map_err(anyhow::Error::from)?;

            for entry in fs_entries {
                let entry = entry?;
                let is_dir = entry.file_type()?.is_dir();

                if is_dir {
                    if let Some(file_name) = entry.file_name().to_str() {
                        if hash_regex.is_match(file_name) {
                            return Ok(false);
                        }
                    }
                }
            }

            Ok(true)
        } else {
            Ok(true)
        }
    }
}

/// `resolveMaxCacheSize`: `NX_MAX_CACHE_SIZE`, nx.json's, or a tenth of the disk.
/// 0 is unlimited
pub fn resolve_max_cache_size(
    nx_json: Option<&serde_json::Value>,
    cache_path: &str,
) -> napi::Result<i64> {
    use napi::bindgen_prelude::Either;
    use serde_json::Value;
    let raw = match (std::env::var("NX_MAX_CACHE_SIZE").ok(), nx_json) {
        (Some(env), _) => Either::B(env),
        // napi reads null as absent
        (None, None | Some(Value::Null)) => {
            return Ok(get_default_max_cache_size(cache_path.into()));
        }
        (None, Some(Value::Number(n))) => Either::A(n.as_f64().unwrap_or(f64::NAN)),
        (None, Some(Value::String(s))) => Either::B(s.clone()),
        // Its `toString()`
        (None, Some(other)) => Either::B(
            serde_json::from_value::<nx_js_value::JsValue>(other.clone())
                .map_err(|e| napi::Error::from_reason(e.to_string()))?
                .template(),
        ),
    };
    Ok(super::max_cache_size::parse_max_cache_size(raw)? as i64)
}

/// A tenth of the filesystem that holds `cache_path`, asked of that one
/// filesystem through its nearest existing ancestor (the cache directory may
/// not exist yet). Listing every mounted disk instead costs, on macOS, IOKit
/// and CacheDelete round trips per mount on the thread that is about to run
/// tasks, and those stall while disk images attach or detach.
#[napi]
fn get_default_max_cache_size(cache_path: PathBuf) -> i64 {
    // WASI cannot ask a filesystem for its size.
    #[cfg(target_arch = "wasm32")]
    let _ = cache_path;
    #[cfg(not(target_arch = "wasm32"))]
    for directory in cache_path.ancestors() {
        match fs4::total_space(directory) {
            Ok(total) => return (total as f64 * 0.1) as i64,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(error) => {
                debug!(
                    "Could not read the filesystem size of {}: {error}",
                    directory.display()
                );
                break;
            }
        }
    }

    // Default to 100gb
    100 * 1024 * 1024 * 1024
}

fn try_and_retry<T, F>(mut f: F) -> anyhow::Result<T>
where
    F: FnMut() -> anyhow::Result<T>,
{
    let mut attempts = 0;
    // Generate a random number between 2 and 4 to raise to the power of attempts
    let base_exponent = rand::random::<f64>() * 2.0 + 2.0;
    let base_timeout = 15;

    loop {
        attempts += 1;
        match f() {
            Ok(result) => return Ok(result),
            Err(e) => {
                // Max time is 15 * (4 + 4² + 4³ + 4⁴ + 4⁵) = 20460ms
                if attempts == 6 {
                    // After enough attempts, throw the error
                    return Err(e);
                }
                let timeout = base_timeout as f64 * base_exponent.powi(attempts);
                std::thread::sleep(std::time::Duration::from_millis(timeout as u64));
            }
        }
    }
}

#[cfg(test)]
mod test {
    use super::*;

    use assert_fs::TempDir;
    use std::fs::{File, create_dir_all};
    #[cfg(unix)]
    use std::os::unix::fs::symlink;
    use std::time::Duration;

    fn write_log(dir: &Path, name: &str, bytes: usize, age: Duration) -> PathBuf {
        create_dir_all(dir).unwrap();
        let path = dir.join(name);
        std::fs::write(&path, vec![b'x'; bytes]).unwrap();
        let mtime = SystemTime::now() - age;
        File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(mtime)
            .unwrap();
        path
    }

    const HOUR: Duration = Duration::from_secs(3600);

    fn sweep(dir: &Path, max_bytes: u64) {
        sweep_logs(dir, SystemTime::now(), 7 * 24 * HOUR, max_bytes, HOUR).unwrap();
    }

    #[test]
    fn sweep_batch_outputs_is_a_noop_without_the_directory() {
        let temp = TempDir::new().unwrap();
        // Nothing has captured a batch log yet; this runs on every command.
        sweep_batch_outputs(temp.path().to_path_buf()).unwrap();
    }

    #[test]
    fn sweep_batch_outputs_deletes_by_age() {
        let temp = TempDir::new().unwrap();
        let old = write_log(temp.path(), "old.log", 16, 8 * 24 * HOUR);
        let fresh = write_log(temp.path(), "fresh.log", 16, Duration::from_secs(30));

        sweep(temp.path(), u64::MAX);

        assert!(
            !old.exists(),
            "a log past the age limit should be collected"
        );
        assert!(fresh.exists(), "a log inside the window should survive");
    }

    #[test]
    fn sweep_batch_outputs_evicts_oldest_first_to_the_budget() {
        let temp = TempDir::new().unwrap();
        let oldest = write_log(temp.path(), "a.log", 100, 5 * HOUR);
        let middle = write_log(temp.path(), "b.log", 100, 4 * HOUR);
        let newest = write_log(temp.path(), "c.log", 100, 3 * HOUR);

        // 300 bytes present, budget 150: the two oldest go.
        sweep(temp.path(), 150);

        assert!(!oldest.exists());
        assert!(!middle.exists());
        assert!(
            newest.exists(),
            "eviction stops as soon as it is under budget"
        );
    }

    #[test]
    fn sweep_batch_outputs_will_not_evict_a_log_a_live_batch_may_still_hold() {
        let temp = TempDir::new().unwrap();
        // Far over budget, but written seconds ago - a running batch appends to
        // its log for the life of the batch, possibly from another Nx process,
        // so evicting this loses the only copy of a run still going.
        let live = write_log(temp.path(), "live.log", 500, Duration::from_secs(5));
        let stale = write_log(temp.path(), "stale.log", 500, 3 * HOUR);

        sweep(temp.path(), 100);

        assert!(live.exists(), "a log written within the hour is off limits");
        assert!(!stale.exists(), "an older one over budget still goes");
    }

    #[cfg(unix)]
    #[test]
    fn sweep_batch_outputs_will_not_follow_a_symlinked_directory() {
        let temp = TempDir::new().unwrap();
        // What an agent confined to `~/.nx` can plant: `batchOutputs` pointing
        // somewhere it was never granted. Following it would delete that
        // directory's aged files instead of our own.
        let victim = temp.path().join("victim");
        let aged = write_log(&victim, "secrets.env", 16, 8 * 24 * HOUR);
        let link = temp.path().join("batchOutputs");
        std::os::unix::fs::symlink(&victim, &link).unwrap();

        sweep(&link, u64::MAX);

        assert!(
            aged.exists(),
            "a symlinked sweep root must be refused, not walked"
        );
    }

    #[test]
    fn default_max_cache_size_probes_the_nearest_existing_ancestor() {
        let dir = std::env::temp_dir();
        let existing = get_default_max_cache_size(dir.clone());
        let nested = get_default_max_cache_size(dir.join("nx-does-not-exist").join("cache"));
        assert!(existing > 0);
        assert_eq!(nested, existing);
    }

    #[cfg(unix)]
    #[test]
    fn normalize_outputs_relativizes_in_workspace_absolute_paths() {
        let ws = Path::new("/ws/root");
        let out = normalize_outputs(
            ws,
            vec!["dist".to_string(), "/ws/root/build/app".to_string()],
        )
        .unwrap();
        assert_eq!(out, vec!["dist".to_string(), "build/app".to_string()]);
    }

    #[cfg(unix)]
    #[test]
    fn normalize_outputs_errors_on_paths_outside_workspace() {
        let ws = Path::new("/ws/root");
        // Absolute path outside the workspace.
        assert!(normalize_outputs(ws, vec!["/etc/cron.d/evil".to_string()]).is_err());
        // Relative path climbing out via `..`.
        assert!(normalize_outputs(ws, vec!["../../escape".to_string()]).is_err());
        // A valid output alongside an escaping one still errors.
        assert!(
            normalize_outputs(ws, vec!["dist".to_string(), "../../escape".to_string()]).is_err()
        );
    }

    #[cfg(windows)]
    #[test]
    fn normalize_outputs_relativizes_in_workspace_absolute_paths() {
        let ws = Path::new(r"C:\ws\root");
        // A drive-letter absolute path inside the workspace is relativized and
        // its separators normalized to forward slashes.
        let out = normalize_outputs(
            ws,
            vec!["dist".to_string(), r"C:\ws\root\build\app".to_string()],
        )
        .unwrap();
        assert_eq!(out, vec!["dist".to_string(), "build/app".to_string()]);
    }

    #[test]
    fn normalize_outputs_keeps_escapes_in_relative_outputs() {
        let ws = Path::new(if cfg!(windows) {
            r"C:\ws\root"
        } else {
            "/ws/root"
        });
        let outputs = vec![
            r"app/\(group\)/**".to_string(),
            r"dist/\[id\].js".to_string(),
        ];
        assert_eq!(normalize_outputs(ws, outputs.clone()).unwrap(), outputs);
    }

    #[cfg(windows)]
    #[test]
    fn normalize_outputs_errors_on_paths_outside_workspace() {
        let ws = Path::new(r"C:\ws\root");
        // Absolute path on the same drive but outside the workspace.
        assert!(normalize_outputs(ws, vec![r"C:\Windows\System32".to_string()]).is_err());
        // Absolute path on a different drive.
        assert!(normalize_outputs(ws, vec![r"D:\elsewhere".to_string()]).is_err());
        // Relative path climbing out via `..`.
        assert!(normalize_outputs(ws, vec![r"..\..\escape".to_string()]).is_err());
        // A valid output alongside an escaping one still errors.
        assert!(
            normalize_outputs(ws, vec!["dist".to_string(), r"..\..\escape".to_string()]).is_err()
        );
    }

    /// A cache over `db` and `cache_dir` with its workspace at `workspace`.
    /// Two caches can share `db` (two Nx processes in one workspace) or only
    /// `cache_dir` (two workspaces on one cache directory).
    fn cache_with(workspace: &Path, db: &Path, cache_dir: &Path) -> NxCache {
        create_dir_all(workspace).unwrap();
        let db = crate::native::db::initialize::initialize_db(db).unwrap();
        NxCache::new(
            workspace.to_path_buf(),
            cache_dir.to_path_buf(),
            &External::new(Arc::new(Mutex::new(db))),
            None,
            None,
        )
        .unwrap()
    }

    /// A workspace, a cache directory and a database of its own under `temp`.
    fn cache_in(temp: &TempDir) -> NxCache {
        cache_with(
            &temp.path().join("workspace"),
            &temp.path().join("test.db"),
            &temp.path().join("cache"),
        )
    }

    /// `cache_outputs.hash` references `task_details`, which Nx fills in
    /// before it stores a task.
    fn record_task(cache: &NxCache, hash: &str) {
        cache
            .db
            .lock()
            .unwrap()
            .execute(
                "INSERT OR IGNORE INTO task_details (hash, project, target) VALUES (?1, 'app', 'build')",
                params![hash],
            )
            .unwrap();
    }

    /// Builds one output file for `hash` in the workspace and stores it with
    /// the terminal output `log`.
    fn put_output(cache: &mut NxCache, hash: &str) {
        record_task(cache, hash);
        let output = cache.workspace_root.join("dist").join(hash);
        create_dir_all(&output).unwrap();
        std::fs::write(output.join("main.js"), b"built").unwrap();
        cache
            .put(
                hash.to_string(),
                "log".to_string(),
                vec![format!("dist/{hash}")],
                0,
            )
            .unwrap();
    }

    /// `(is_cache_entry, size)` of the row for `hash`, if there is one.
    fn record_for(cache: &NxCache, hash: &str) -> Option<(bool, i64)> {
        cache
            .db
            .lock()
            .unwrap()
            .query_row(
                "SELECT is_cache_entry, size FROM cache_outputs WHERE hash = ?1",
                params![hash],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap()
    }

    fn roots(entries: &[&[&str]]) -> Vec<Vec<String>> {
        entries
            .iter()
            .map(|e| e.iter().map(|r| r.to_string()).collect())
            .collect()
    }

    #[test]
    fn outputs_overlap_when_one_root_holds_another() {
        assert!(!outputs_overlap(&roots(&[&["dist/a"], &["dist/b"]])));
        assert!(!outputs_overlap(&roots(&[&["dist/a", "dist/a/x"]])));
        assert!(outputs_overlap(&roots(&[&["dist/a"], &["dist/a"]])));
        assert!(outputs_overlap(&roots(&[&["dist"], &["dist/b"]])));
        assert!(outputs_overlap(&roots(&[&["dist/a/x"], &["dist/a"]])));
        assert!(outputs_overlap(&roots(&[&["out", "dist"], &["dist/b"]])));
        // A glob's root is its literal directory
        assert!(!outputs_overlap(&[
            output_roots(Path::new("/ws"), &["dist/a/**/*.js".into()]).unwrap(),
            output_roots(Path::new("/ws"), &["dist/b".into()]).unwrap(),
        ]));
    }

    #[test]
    fn copy_files_from_cache_batch_restores_every_entry() {
        let temp = TempDir::new().unwrap();
        let mut cache = cache_in(&temp);
        put_output(&mut cache, "a");
        put_output(&mut cache, "b");
        remove_items(&[cache.workspace_root.join("dist")]).unwrap();

        let entries = ["a", "b"].map(|hash| CacheRestore {
            cached_result: cache.get(hash.to_string()).unwrap().unwrap(),
            outputs: vec![format!("dist/{hash}")],
        });
        let files = cache.copy_files_from_cache_batch(entries.into()).unwrap();

        assert_eq!(files.len(), 2);
        for hash in ["a", "b"] {
            let restored = cache.workspace_root.join("dist").join(hash).join("main.js");
            assert_eq!(std::fs::read(restored).unwrap(), b"built");
        }
    }

    const LOG_SIZE: i64 = "log".len() as i64;

    #[test]
    fn caches_sharing_a_db_evict_concurrently_without_database_busy() {
        let temp = TempDir::new().unwrap();
        let caches: Vec<NxCache> = (0..8)
            .map(|_| {
                let mut cache = cache_with(
                    &temp.path().join("workspace"),
                    &temp.path().join("test.db"),
                    &temp.path().join("cache"),
                );
                cache.max_cache_size = 500;
                cache
            })
            .collect();

        std::thread::scope(|scope| {
            for (process, cache) in caches.iter().enumerate() {
                scope.spawn(move || {
                    for n in 0..100 {
                        let hash = format!("{process}-{n}");
                        let artifacts = cache.cache_path.join(&hash);
                        create_dir_all(&artifacts).unwrap();
                        for file in 0..20 {
                            std::fs::write(artifacts.join(file.to_string()), b"built").unwrap();
                        }
                        record_task(cache, &hash);
                        cache.record_to_cache(&hash, 0, 10).unwrap();
                    }
                });
            }
        });

        // Each headroom is stale once the others write; the end-of-run check
        // catches what they let through.
        caches[0].remove_old_cache_records().unwrap();
        assert!(caches[0].get_cache_size().unwrap() <= 500);
    }

    /// Stores a row of `size` bytes the way another process sharing the
    /// database would, without touching this cache's headroom.
    fn record_elsewhere(cache: &NxCache, hash: &str, size: i64) {
        record_task(cache, hash);
        cache
            .db
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO cache_outputs (hash, code, size) VALUES (?1, 0, ?2)",
                params![hash, size],
            )
            .unwrap();
    }

    #[test]
    fn cache_size_is_measured_only_once_records_use_up_the_headroom() {
        let temp = TempDir::new().unwrap();
        let mut cache = cache_in(&temp);
        cache.max_cache_size = 1000;

        record_task(&cache, "first");
        cache.record_to_cache("first", 0, 100).unwrap();
        record_elsewhere(&cache, "elsewhere", 5000);

        record_task(&cache, "within");
        cache.record_to_cache("within", 0, 10).unwrap();
        assert_eq!(cache.get_cache_size().unwrap(), 5110);

        record_task(&cache, "crossing");
        cache.record_to_cache("crossing", 0, 890).unwrap();
        assert!(cache.get_cache_size().unwrap() <= 900);
    }

    #[test]
    fn remove_old_cache_records_measures_the_cache_whatever_the_headroom() {
        let temp = TempDir::new().unwrap();
        let mut cache = cache_in(&temp);
        cache.max_cache_size = 1000;

        record_task(&cache, "first");
        cache.record_to_cache("first", 0, 100).unwrap();
        record_elsewhere(&cache, "elsewhere", 5000);

        cache.remove_old_cache_records().unwrap();
        assert!(cache.get_cache_size().unwrap() <= 900);
    }

    #[test]
    fn overlapping_outputs_are_copied_once_when_saved_and_restored() {
        let cases: &[(&[&str], &[&str])] = &[
            (
                &["dist/app/main.js", "dist", "./dist"],
                &["dist/app/main.js"],
            ),
            (
                &["apps/a", "apps/a/../../dist/apps/a"],
                &["apps/a/first.js", "dist/apps/a/second.js"],
            ),
        ];
        for &(outputs, files) in cases {
            let temp = TempDir::new().unwrap();
            let mut cache = cache_in(&temp);
            let hash = "1".to_string();
            record_task(&cache, &hash);
            let built = b"built";
            for file in files {
                let path = cache.workspace_root.join(file);
                create_dir_all(path.parent().unwrap()).unwrap();
                write(path, built).unwrap();
            }
            let outputs: Vec<String> = outputs.iter().map(|path| path.to_string()).collect();

            let saved = cache
                .put(hash.clone(), "log".to_string(), outputs.clone(), 0)
                .unwrap();
            assert_eq!(saved.expanded_outputs, outputs);
            let hit = cache.get(hash).unwrap().unwrap();
            let size = hit.size;

            for file in files {
                remove_file(cache.workspace_root.join(file)).unwrap();
            }
            let restored = cache.copy_files_from_cache(hit, outputs.clone()).unwrap();
            assert_eq!(
                (size, restored.map(|restored_files| restored_files.len())),
                (
                    Some(2 * LOG_SIZE + (files.len() * built.len()) as i64),
                    Some(files.len())
                ),
                "{outputs:?}"
            );
            for file in files {
                assert_eq!(
                    std::fs::read(cache.workspace_root.join(file)).unwrap(),
                    built
                );
            }
        }
    }

    #[test]
    fn restore_keeps_a_file_where_a_glob_match_needs_a_directory() {
        let temp = TempDir::new().unwrap();
        let cache = cache_in(&temp);
        let source = cache.workspace_root.join("src/checkout.ts");
        create_dir_all(source.parent().unwrap()).unwrap();
        std::fs::write(&source, "source").unwrap();
        let artifact = temp.path().join("artifact");
        create_dir_all(artifact.join("src/checkout.ts")).unwrap();
        std::fs::write(artifact.join("src/checkout.ts/x.generated.ts"), "gen").unwrap();

        let result = cache.copy_files_from_cache(
            CachedResult {
                outputs_path: artifact.to_str().unwrap().to_string(),
                ..Default::default()
            },
            vec!["src/**/*.generated.ts".to_string()],
        );

        assert!(result.is_err());
        assert_eq!(std::fs::read_to_string(&source).unwrap(), "source");
    }

    #[cfg(unix)]
    #[test]
    fn restore_replaces_a_linked_glob_root_without_reading_through_it() {
        let temp = TempDir::new().unwrap();
        let cache = cache_in(&temp);
        let elsewhere = temp.path().join("elsewhere");
        create_dir_all(&elsewhere).unwrap();
        std::fs::write(elsewhere.join("a"), "outside").unwrap();
        std::os::unix::fs::symlink(&elsewhere, cache.workspace_root.join("dist")).unwrap();
        let artifact = temp.path().join("artifact");
        create_dir_all(artifact.join("dist/a")).unwrap();
        std::fs::write(artifact.join("dist/a/main.js"), "built").unwrap();

        cache
            .copy_files_from_cache(
                CachedResult {
                    outputs_path: artifact.to_str().unwrap().to_string(),
                    ..Default::default()
                },
                vec!["dist/**/*.js".to_string()],
            )
            .unwrap();

        assert!(!cache.workspace_root.join("dist").is_symlink());
        assert_eq!(
            std::fs::read_to_string(cache.workspace_root.join("dist/a/main.js")).unwrap(),
            "built"
        );
        assert_eq!(
            std::fs::read_to_string(elsewhere.join("a")).unwrap(),
            "outside"
        );
    }

    #[test]
    fn get_is_a_miss_once_the_artifact_directory_is_gone() {
        let temp = TempDir::new().unwrap();
        let mut cache = cache_in(&temp);
        put_output(&mut cache, "1");
        let hit = cache.get("1".to_string()).unwrap().unwrap();
        assert!(Path::new(&hit.outputs_path).is_dir());
        let (_, stored_size) = record_for(&cache, "1").unwrap();
        assert!(stored_size > 2 * LOG_SIZE);

        // The cache directory was emptied, moved or repointed; the database
        // still holds the row.
        std::fs::remove_dir_all(&hit.outputs_path).unwrap();

        assert!(cache.get("1".to_string()).unwrap().is_none());
        // The row now counts only the terminal output it still owns, which
        // stays on disk for `remove_old_cache_records`.
        assert_eq!(record_for(&cache, "1"), Some((false, LOG_SIZE)));
        assert!(cache.get_task_outputs_path_internal("1").is_file());
        assert_eq!(cache.get_cache_size().unwrap(), LOG_SIZE);
        assert!(cache.get("1".to_string()).unwrap().is_none());

        // The task reruns and its next put is a hit again.
        put_output(&mut cache, "1");
        assert!(cache.get("1".to_string()).unwrap().is_some());
        assert_eq!(record_for(&cache, "1"), Some((true, stored_size)));
    }

    #[test]
    fn get_batch_demotes_only_the_records_whose_artifacts_are_gone() {
        let temp = TempDir::new().unwrap();
        let mut cache = cache_in(&temp);
        put_output(&mut cache, "1");
        put_output(&mut cache, "2");
        let (_, stored_size) = record_for(&cache, "1").unwrap();
        std::fs::remove_dir_all(cache.cache_path.join("2")).unwrap();

        let results = cache
            .get_batch(vec!["1".to_string(), "2".to_string(), "3".to_string()])
            .unwrap();

        assert!(results[0].is_some());
        assert!(results[1].is_none());
        assert!(results[2].is_none());
        assert_eq!(record_for(&cache, "1"), Some((true, stored_size)));
        assert_eq!(record_for(&cache, "2"), Some((false, LOG_SIZE)));
        assert_eq!(record_for(&cache, "3"), None);
        assert!(cache.get_task_outputs_path_internal("1").is_file());
        assert!(cache.get_task_outputs_path_internal("2").is_file());
        assert_eq!(cache.get_cache_size().unwrap(), stored_size + LOG_SIZE);
    }

    #[cfg(unix)]
    #[test]
    fn put_does_not_read_an_output_through_a_link() {
        let temp = TempDir::new().unwrap();
        let mut cache = cache_in(&temp);
        record_task(&cache, "1");
        let elsewhere = temp.path().join("elsewhere");
        create_dir_all(elsewhere.join("api")).unwrap();
        std::fs::write(elsewhere.join("api/.env"), b"SECRET").unwrap();
        create_dir_all(cache.workspace_root.join("dist")).unwrap();
        std::os::unix::fs::symlink(&elsewhere, cache.workspace_root.join("dist/packages")).unwrap();

        let stored = cache
            .put(
                "1".to_string(),
                "log".to_string(),
                vec!["dist/packages/api".to_string()],
                0,
            )
            .unwrap();

        assert!(stored.expanded_outputs.is_empty());
        assert!(stored.files.is_empty());
        assert_eq!(stored.outputs_below_a_link, ["dist/packages/api"]);
        assert!(!cache.cache_path.join("1").exists());
        assert!(cache.get("1".to_string()).unwrap().is_none());
        assert_eq!(record_for(&cache, "1"), Some((false, LOG_SIZE)));

        // A linked output is stored as the link, trailing `/` or not.
        cache
            .put(
                "1".to_string(),
                "log".to_string(),
                vec!["dist/packages/".to_string()],
                0,
            )
            .unwrap();

        assert_eq!(
            cache
                .cache_path
                .join("1/dist/packages")
                .read_link()
                .unwrap(),
            elsewhere
        );
    }

    /// Leaves `log` as this process's own output for an uncached run of `hash`.
    fn run_uncached(cache: &NxCache, hash: &str, log: &str) {
        record_task(cache, hash);
        std::fs::write(cache.get_run_output_path(hash.to_string()), log).unwrap();
        cache
            .record_terminal_outputs(vec![TerminalOutputRecord {
                hash: hash.to_string(),
                size: log.len() as i64,
            }])
            .unwrap();
    }

    fn put_with_code(cache: &NxCache, hash: &str, log: &str, code: i16) -> CachedOutputs {
        cache
            .put(
                hash.to_string(),
                log.to_string(),
                vec![format!("dist/{hash}")],
                code,
            )
            .unwrap()
    }

    fn latest_output(cache: &NxCache, hash: &str) -> String {
        read_to_string(cache.get_task_outputs_path_internal(hash)).unwrap()
    }

    fn hit(cache: &NxCache, hash: &str) -> (i16, String) {
        let hit = cache.get(hash.to_string()).unwrap().unwrap();
        (hit.code, hit.terminal_output.unwrap())
    }

    #[test]
    fn a_hit_replays_the_stored_output_after_a_later_run_fails() {
        let temp = TempDir::new().unwrap();
        let mut cache = cache_in(&temp);
        put_output(&mut cache, "1");
        let stored = record_for(&cache, "1");

        run_uncached(&cache, "1", "failed");

        // Nx Cloud reads the latest run's output here.
        assert_eq!(latest_output(&cache, "1"), "failed");
        assert_eq!(hit(&cache, "1"), (0, "log".to_string()));
        assert_eq!(latest_output(&cache, "1"), "log");
        assert_eq!(record_for(&cache, "1"), stored);
    }

    #[test]
    fn an_entry_stored_without_a_result_file_survives_a_later_failure() {
        let temp = TempDir::new().unwrap();
        let mut cache = cache_in(&temp);
        put_output(&mut cache, "1");
        remove_file(cache.cache_path.join("1").join(RESULT_FILE)).unwrap();
        assert_eq!(hit(&cache, "1"), (0, "log".to_string()));

        run_uncached(&cache, "1", "failed");

        assert_eq!(latest_output(&cache, "1"), "failed");
        assert_eq!(hit(&cache, "1"), (0, "log".to_string()));
    }

    #[test]
    fn an_entry_that_lost_its_output_does_not_replay_a_later_failure() {
        let temp = TempDir::new().unwrap();
        let mut cache = cache_in(&temp);
        put_output(&mut cache, "1");
        remove_file(cache.cache_path.join("1").join(RESULT_FILE)).unwrap();
        remove_file(cache.get_task_outputs_path_internal("1")).unwrap();

        run_uncached(&cache, "1", "failed");

        assert_eq!(hit(&cache, "1"), (0, String::new()));
    }

    #[test]
    fn an_uncached_run_is_logged_but_never_replayed() {
        let temp = TempDir::new().unwrap();
        let mut cache = cache_in(&temp);

        run_uncached(&cache, "1", "failed");

        assert_eq!(latest_output(&cache, "1"), "failed");
        assert!(cache.get("1".to_string()).unwrap().is_none());

        put_output(&mut cache, "1");
        assert_eq!(hit(&cache, "1"), (0, "log".to_string()));
        assert_eq!(latest_output(&cache, "1"), "log");
    }

    fn stored_file(cache: &NxCache, hash: &str) -> String {
        read_to_string(cache.cache_path.join(format!("{hash}/dist/{hash}/main.js"))).unwrap()
    }

    fn build(cache: &NxCache, hash: &str, contents: &str) {
        let output = cache.workspace_root.join("dist").join(hash);
        create_dir_all(&output).unwrap();
        std::fs::write(output.join("main.js"), contents).unwrap();
    }

    #[test]
    fn put_keeps_a_stored_result() {
        let temp = TempDir::new().unwrap();
        let mut cache = cache_in(&temp);
        put_output(&mut cache, "1");
        let stored = record_for(&cache, "1");
        build(&cache, "1", "rebuilt differently");

        for code in [0, 1] {
            assert!(put_with_code(&cache, "1", "second", code).already_stored);
            assert_eq!(latest_output(&cache, "1"), "second");
        }

        assert_eq!(hit(&cache, "1"), (0, "log".to_string()));
        assert_eq!(record_for(&cache, "1"), stored);
        assert_eq!(stored_file(&cache, "1"), "built");
    }

    #[test]
    fn a_result_stored_while_another_is_copied_is_kept() {
        let temp = TempDir::new().unwrap();
        let mut cache = cache_in(&temp);
        build(&cache, "1", "broken");
        let staging = staged_results_path(&cache.cache_path).join("slow");
        let staged = staging.join("new");
        copy_and_list(
            &cache.workspace_root.join("dist"),
            &staged.join("dist"),
            None,
        )
        .unwrap();
        write_result(&staged, 1, "failed").unwrap();
        put_output(&mut cache, "1");

        for code in [0, 1] {
            let replaced = staging.join("replaced");
            assert!(!cache.publish(&staged, &replaced, "1", code, 6).unwrap());
        }

        assert_eq!(hit(&cache, "1"), (0, "log".to_string()));
        assert_eq!(stored_file(&cache, "1"), "built");
    }

    #[test]
    fn overlapping_puts_never_mix_two_results() {
        let temp = TempDir::new().unwrap();
        let shared = |name: &str| {
            cache_with(
                &temp.path().join(name),
                &temp.path().join("test.db"),
                &temp.path().join("cache"),
            )
        };
        let caches = [("a", 0), ("b", 1)].map(|(name, code)| (shared(name), name, code));
        for n in 0..50 {
            let hash = n.to_string();
            record_task(&caches[0].0, &hash);
            let start = std::sync::Barrier::new(2);
            std::thread::scope(|scope| {
                for (cache, name, code) in &caches {
                    for file in 0..10 {
                        let output = cache.workspace_root.join("dist").join(&hash);
                        create_dir_all(&output).unwrap();
                        std::fs::write(output.join(file.to_string()), name).unwrap();
                    }
                    let (hash, start) = (&hash, &start);
                    scope.spawn(move || {
                        start.wait();
                        try_and_retry(|| {
                            let outputs = vec![format!("dist/{hash}")];
                            cache.put(hash.clone(), name.to_string(), outputs, *code)
                        })
                        .unwrap();
                    });
                }
            });

            // The success wins whichever finished first.
            assert_eq!(hit(&caches[1].0, &hash), (0, "a".to_string()));
            let entry = caches[0].0.cache_path.join(&hash).join("dist").join(&hash);
            for file in 0..10 {
                let stored = read_to_string(entry.join(file.to_string())).unwrap();
                assert_eq!(stored, "a", "{hash}/{file}");
            }
        }
        let staged = staged_results_path(&caches[0].0.cache_path);
        assert_eq!(read_dir(staged).unwrap().count(), 0);
    }

    #[test]
    fn a_failure_never_replaces_a_success_stored_through_another_db() {
        let temp = TempDir::new().unwrap();
        let cache_dir = temp.path().join("cache");
        let cache_of = |name: &str| {
            let db = temp.path().join(format!("{name}.db"));
            cache_with(&temp.path().join(name), &db, &cache_dir)
        };
        let (mut a, b) = (cache_of("a"), cache_of("b"));
        put_output(&mut a, "1");
        record_task(&b, "1");
        build(&b, "1", "broken");

        assert!(put_with_code(&b, "1", "failed", 1).already_stored);
        assert!(b.get("1".to_string()).unwrap().is_none());
        assert_eq!(hit(&a, "1"), (0, "log".to_string()));
        assert_eq!(stored_file(&a, "1"), "built");

        // `b` never serves an entry its own database did not record, so its
        // success is stored in place of the other, output and files together.
        build(&b, "1", "from b");
        assert!(!put_with_code(&b, "1", "log b", 0).already_stored);
        for cache in [&a, &b] {
            assert_eq!(hit(cache, "1"), (0, "log b".to_string()));
            assert_eq!(stored_file(cache, "1"), "from b");
        }
    }

    #[test]
    fn a_success_replaces_a_stored_failure() {
        let temp = TempDir::new().unwrap();
        let cache = cache_in(&temp);
        record_task(&cache, "1");
        assert!(!put_with_code(&cache, "1", "failed", 1).already_stored);
        assert!(put_with_code(&cache, "1", "failed again", 1).already_stored);
        assert_eq!(hit(&cache, "1"), (1, "failed".to_string()));

        assert!(!put_with_code(&cache, "1", "passed", 0).already_stored);

        assert_eq!(hit(&cache, "1"), (0, "passed".to_string()));
    }

    #[cfg(unix)]
    #[test]
    fn a_failed_eviction_does_not_fail_the_put_that_caused_it() {
        use std::os::unix::fs::PermissionsExt;
        let temp = TempDir::new().unwrap();
        let mut cache = cache_in(&temp);
        put_output(&mut cache, "old");
        cache.max_cache_size = 1;
        let locked = cache.cache_path.join("old/dist/old");
        let set_mode = |mode| {
            std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(mode)).unwrap()
        };
        set_mode(0o555);
        // Root ignores the mode, and there is no failure to see.
        let evictable = remove_file(locked.join("main.js")).is_ok();
        record_task(&cache, "new");
        build(&cache, "new", "built");

        let put = cache.put("new".into(), "log".into(), vec!["dist/new".into()], 0);

        if !evictable {
            set_mode(0o755);
            assert!(locked.exists(), "the eviction should have failed");
        }
        assert!(!put.unwrap().already_stored);
    }

    #[cfg(unix)]
    #[test]
    fn a_remote_artifact_cannot_supply_the_output_to_replay() {
        let temp = TempDir::new().unwrap();
        let cache = cache_in(&temp);
        let existing = temp.path().join("existing");
        std::fs::write(&existing, "7\nuntouched").unwrap();
        let missing = temp.path().join("missing");
        let plants: [(&str, &dyn Fn(&Path)); 3] = [
            ("existing", &|at| symlink(&existing, at).unwrap()),
            ("missing", &|at| symlink(&missing, at).unwrap()),
            ("directory", &|at| {
                create_dir_all(at.join("nested")).unwrap()
            }),
        ];
        for (hash, plant) in plants {
            let result = remote_artifact(&cache, hash, |app| {
                plant(&app.join("../..").join(RESULT_FILE))
            });

            assert!(apply_remote(&cache, hash, result), "{hash}");

            assert_eq!(hit(&cache, hash), (0, "log".to_string()), "{hash}");
        }
        assert_eq!(read_to_string(&existing).unwrap(), "7\nuntouched");
        assert!(!missing.exists());
    }

    #[cfg(unix)]
    #[test]
    fn a_link_in_a_recorded_entry_is_neither_replayed_nor_written_through() {
        let temp = TempDir::new().unwrap();
        let mut cache = cache_in(&temp);
        let existing = temp.path().join("existing");
        std::fs::write(&existing, "7\nplanted").unwrap();
        let missing = temp.path().join("missing");
        for (hash, target) in [("1", &existing), ("2", &missing)] {
            put_output(&mut cache, hash);
            let result = cache.cache_path.join(hash).join(RESULT_FILE);
            remove_file(&result).unwrap();
            symlink(target, &result).unwrap();
            assert_eq!(hit(&cache, hash), (0, "log".to_string()));

            run_uncached(&cache, hash, "failed");

            assert_eq!(hit(&cache, hash), (0, "log".to_string()));
        }
        assert_eq!(read_to_string(&existing).unwrap(), "7\nplanted");
        assert!(!missing.exists());
    }

    #[cfg(unix)]
    #[test]
    fn put_does_not_write_through_a_link_copied_from_the_workspace() {
        let temp = TempDir::new().unwrap();
        let cache = cache_in(&temp);
        record_task(&cache, "1");
        let missing = temp.path().join("missing");
        symlink(&missing, cache.workspace_root.join(RESULT_FILE)).unwrap();

        cache
            .put("1".into(), "log".into(), vec![".".into()], 0)
            .unwrap();

        assert!(!missing.exists());
        assert_eq!(hit(&cache, "1"), (0, "log".to_string()));
    }

    #[test]
    fn a_restore_leaves_the_result_file_in_the_cache() {
        for outputs in [&["*"][..], &["**/*"], &["."], &["!node_modules"]] {
            let temp = TempDir::new().unwrap();
            let cache = cache_in(&temp);
            record_task(&cache, "1");
            build(&cache, "1", "built");
            std::fs::write(cache.workspace_root.join(".dotfile"), "").unwrap();
            let outputs: Vec<String> = outputs.iter().map(|o| o.to_string()).collect();
            cache
                .put("1".into(), "log".into(), outputs.clone(), 0)
                .unwrap();
            std::fs::remove_dir_all(&cache.workspace_root).unwrap();
            create_dir_all(&cache.workspace_root).unwrap();

            let result = cache.get("1".into()).unwrap().unwrap();
            cache
                .copy_files_from_cache(result, outputs.clone())
                .unwrap();

            let mut restored: Vec<_> = read_dir(&cache.workspace_root)
                .unwrap()
                .map(|entry| entry.unwrap().file_name())
                .collect();
            restored.sort();
            assert_eq!(restored, [".dotfile", "dist"], "{outputs:?}");
        }
    }

    #[test]
    fn a_put_that_cannot_move_its_log_is_still_this_runs_result() {
        let temp = TempDir::new().unwrap();
        let cache = cache_in(&temp);
        record_task(&cache, "1");
        build(&cache, "1", "built");
        create_dir_all(cache.get_task_outputs_path_internal("1").join("blocked")).unwrap();

        assert!(!put_with_code(&cache, "1", "log", 0).already_stored);

        assert_eq!(hit(&cache, "1"), (0, "log".to_string()));
    }

    #[test]
    fn a_failure_is_stored_over_what_a_failed_download_left() {
        let temp = TempDir::new().unwrap();
        let cache = cache_in(&temp);
        record_task(&cache, "1");
        let partial = cache.cache_path.join("1/dist/1");
        create_dir_all(&partial).unwrap();
        std::fs::write(partial.join("partial.js"), "part").unwrap();
        build(&cache, "1", "broken");

        assert!(!put_with_code(&cache, "1", "failed", 1).already_stored);

        assert_eq!(hit(&cache, "1"), (1, "failed".to_string()));
        assert_eq!(stored_file(&cache, "1"), "broken");
        assert!(!partial.join("partial.js").exists());
    }

    #[test]
    fn a_later_output_waits_when_the_stored_one_cannot_be_kept() {
        let temp = TempDir::new().unwrap();
        let mut cache = cache_in(&temp);
        put_output(&mut cache, "1");
        remove_file(cache.cache_path.join("1").join(RESULT_FILE)).unwrap();
        let staged = staged_results_path(&cache.cache_path);
        std::fs::remove_dir_all(&staged).unwrap();
        std::fs::write(&staged, "blocks staging").unwrap();

        run_uncached(&cache, "1", "failed");

        assert_eq!(hit(&cache, "1"), (0, "log".to_string()));
    }

    #[test]
    fn a_result_file_in_another_case_is_replaced_by_name() {
        let temp = TempDir::new().unwrap();
        let mut cache = cache_in(&temp);
        put_output(&mut cache, "1");
        let entry = cache.cache_path.join("1");
        remove_file(entry.join(RESULT_FILE)).unwrap();
        std::fs::write(entry.join(RESULT_FILE.to_uppercase()), "7\nplanted").unwrap();

        cache.add_result("1", 0, "log").unwrap();

        let names: Vec<_> = read_dir(&entry)
            .unwrap()
            .map(|file| file.unwrap().file_name())
            .collect();
        assert!(names.contains(&RESULT_FILE.into()), "{names:?}");
        assert_eq!(hit(&cache, "1"), (0, "log".to_string()));
    }

    #[test]
    fn swap_in_fails_when_an_entry_it_was_not_told_of_exists() {
        let temp = TempDir::new().unwrap();
        let [staged, entry] = ["staged", "entry"].map(|name| {
            let dir = temp.path().join(name);
            create_dir_all(&dir).unwrap();
            std::fs::write(dir.join("from"), name).unwrap();
            dir
        });

        assert!(swap_in(&staged, &entry, None).is_err());

        assert_eq!(read_to_string(entry.join("from")).unwrap(), "entry");
    }

    #[test]
    fn the_recorded_size_counts_both_copies_of_the_output() {
        let temp = TempDir::new().unwrap();
        let mut cache = cache_in(&temp);
        put_output(&mut cache, "1");
        assert_eq!(record_for(&cache, "1"), Some((true, 11)));

        record_task(&cache, "2");
        let outputs_path = cache.cache_path.join("2");
        create_dir_all(&outputs_path).unwrap();
        let result = CachedResult {
            terminal_output: Some("log".to_string()),
            outputs_path: outputs_path.to_str().unwrap().to_string(),
            ..Default::default()
        };
        cache
            .apply_remote_cache_results("2".to_string(), result, None)
            .unwrap();
        assert_eq!(record_for(&cache, "2"), Some((true, 6)));
    }

    // Setting the time of a directory needs more than `File::open` on Windows.
    #[cfg(unix)]
    #[test]
    fn remove_old_cache_records_sweeps_abandoned_staged_results() {
        let temp = TempDir::new().unwrap();
        let cache = cache_in(&temp);
        let dir = staged_results_path(&cache.cache_path);
        let [old, fresh] = [("1-a", 25), ("2-b", 1)].map(|(name, hours)| {
            let staging = dir.join(name);
            create_dir_all(staging.join("new")).unwrap();
            let modified = SystemTime::now() - hours * HOUR;
            File::open(&staging)
                .unwrap()
                .set_modified(modified)
                .unwrap();
            staging
        });

        cache.remove_old_cache_records().unwrap();

        assert!(!old.exists());
        assert!(fresh.exists());
    }

    #[test]
    fn remove_old_cache_records_sweeps_old_run_outputs() {
        let temp = TempDir::new().unwrap();
        let cache = cache_in(&temp);
        let dir = run_outputs_path(&cache.cache_path);
        let old = write_log(&dir, "1-other", 16, 8 * 24 * HOUR);
        let fresh = write_log(&dir, "2-other", 16, HOUR);

        cache.remove_old_cache_records().unwrap();

        assert!(!old.exists());
        assert!(fresh.exists());
    }

    #[cfg(unix)]
    #[test]
    fn put_through_a_link_keeps_an_earlier_entry() {
        let temp = TempDir::new().unwrap();
        let mut cache = cache_in(&temp);
        put_output(&mut cache, "1");
        let elsewhere = temp.path().join("elsewhere");
        create_dir_all(elsewhere.join("api")).unwrap();
        std::os::unix::fs::symlink(&elsewhere, cache.workspace_root.join("dist/packages")).unwrap();

        let stored = record_for(&cache, "1");

        let put = cache
            .put(
                "1".to_string(),
                "log".to_string(),
                vec!["dist/packages/api".to_string()],
                0,
            )
            .unwrap();

        assert!(put.already_stored);
        assert!(cache.get("1".to_string()).unwrap().is_some());
        assert_eq!(record_for(&cache, "1"), stored);
    }

    #[cfg(unix)]
    #[test]
    fn restore_does_not_read_an_output_through_a_link() {
        let temp = TempDir::new().unwrap();
        let cache = cache_in(&temp);
        let elsewhere = temp.path().join("elsewhere");
        create_dir_all(elsewhere.join("api")).unwrap();
        std::fs::write(elsewhere.join("api/.env"), b"SECRET").unwrap();
        let artifact = temp.path().join("artifact");
        create_dir_all(&artifact).unwrap();
        std::os::unix::fs::symlink(&elsewhere, artifact.join("dist")).unwrap();

        cache
            .copy_files_from_cache(
                CachedResult {
                    outputs_path: artifact.to_str().unwrap().to_string(),
                    ..Default::default()
                },
                vec!["dist/api".to_string()],
            )
            .unwrap();

        assert!(!cache.workspace_root.join("dist").exists());
    }

    #[test]
    fn a_task_with_no_outputs_still_hits() {
        let temp = TempDir::new().unwrap();
        let mut cache = cache_in(&temp);
        // `put` creates the directory whether or not anything is copied into
        // it, so the directory check cannot turn these into misses.
        record_task(&cache, "1");
        cache
            .put("1".to_string(), "log".to_string(), vec![], 0)
            .unwrap();

        assert!(cache.get("1".to_string()).unwrap().is_some());
        assert!(cache.get_batch(vec!["1".to_string()]).unwrap()[0].is_some());
    }

    /// `get` and `get_batch` both check the directory in `build_cached_result`
    /// and then call `demote_stale_cache_records`. Runs a `put` from `other`
    /// between the two, as a second Nx process would.
    fn put_between_check_and_cleanup(stale: &mut NxCache, other: &mut NxCache, hash: &str) {
        let (code, size) = stale.fetch_cache_rows(&[hash.to_string()]).unwrap()[hash];
        assert!(stale.build_cached_result(hash, code, size).is_none());
        put_output(other, hash);
        stale.demote_stale_cache_records(&[hash.to_string()]);
    }

    #[test]
    fn cleanup_keeps_a_result_stored_meanwhile_in_a_shared_database() {
        let temp = TempDir::new().unwrap();
        let workspace = temp.path().join("workspace");
        let db = temp.path().join("test.db");
        let cache_dir = temp.path().join("cache");
        // Two Nx processes in one workspace: two connections to one database.
        let mut a = cache_with(&workspace, &db, &cache_dir);
        let mut b = cache_with(&workspace, &db, &cache_dir);
        put_output(&mut a, "1");
        let (_, stored_size) = record_for(&a, "1").unwrap();
        std::fs::remove_dir_all(cache_dir.join("1")).unwrap();

        put_between_check_and_cleanup(&mut a, &mut b, "1");

        // B's row is still a cache entry, and both processes hit it with B's
        // terminal output.
        assert_eq!(record_for(&a, "1"), Some((true, stored_size)));
        let hit = b.get("1".to_string()).unwrap().unwrap();
        assert_eq!(hit.terminal_output.as_deref(), Some("log"));
        assert!(a.get("1".to_string()).unwrap().is_some());
    }

    #[test]
    fn cleanup_keeps_a_result_stored_meanwhile_through_a_separate_database() {
        let temp = TempDir::new().unwrap();
        let cache_dir = temp.path().join("cache");
        // Two workspaces sharing one cache directory, a database each.
        let mut a = cache_with(
            &temp.path().join("a/workspace"),
            &temp.path().join("a/test.db"),
            &cache_dir,
        );
        let mut b = cache_with(
            &temp.path().join("b/workspace"),
            &temp.path().join("b/test.db"),
            &cache_dir,
        );
        put_output(&mut a, "1");
        let (_, stored_size) = record_for(&a, "1").unwrap();
        std::fs::remove_dir_all(cache_dir.join("1")).unwrap();

        put_between_check_and_cleanup(&mut a, &mut b, "1");

        // B's row, directory and terminal output are untouched, and A's row
        // describes a directory that exists again.
        assert_eq!(record_for(&b, "1"), Some((true, stored_size)));
        assert!(cache_dir.join("terminalOutputs").join("1").is_file());
        let hit = b.get("1".to_string()).unwrap().unwrap();
        assert_eq!(hit.terminal_output.as_deref(), Some("log"));
        assert_eq!(record_for(&a, "1"), Some((true, stored_size)));
        assert!(a.get("1".to_string()).unwrap().is_some());
    }

    /// A remote artifact for `hash` holding `dist/app/main.js`, after `plant`
    /// adds to its `dist/app`.
    #[cfg(unix)]
    fn remote_artifact(cache: &NxCache, hash: &str, plant: impl FnOnce(&Path)) -> CachedResult {
        record_task(cache, hash);
        let outputs_path = cache.cache_path.join(hash);
        let app = outputs_path.join("dist/app");
        create_dir_all(&app).unwrap();
        std::fs::write(app.join("main.js"), b"built").unwrap();
        plant(&app);
        CachedResult {
            code: 0,
            terminal_output: Some("log".to_string()),
            outputs_path: outputs_path.to_str().unwrap().to_string(),
            size: None,
        }
    }

    #[cfg(unix)]
    fn apply_remote(cache: &NxCache, hash: &str, result: CachedResult) -> bool {
        apply_remote_with_output(cache, hash, result, "dist/app")
    }

    #[cfg(unix)]
    fn apply_remote_with_output(
        cache: &NxCache,
        hash: &str,
        result: CachedResult,
        output: &str,
    ) -> bool {
        apply_remote_with_outputs(cache, hash, result, &[output])
    }

    #[cfg(unix)]
    fn apply_remote_with_outputs(
        cache: &NxCache,
        hash: &str,
        result: CachedResult,
        outputs: &[&str],
    ) -> bool {
        let outputs = outputs.iter().map(|output| output.to_string()).collect();
        cache
            .apply_remote_cache_results(hash.to_string(), result, Some(outputs))
            .unwrap()
            .is_some()
    }

    /// Output sets whose roots are `dist/app` or one of its ancestors.
    #[cfg(unix)]
    const REMOTE_OUTPUTS: [&[&str]; 4] = [
        &["dist/app"],
        &["dist/app/**"],
        &["dist/app/**", "!dist/app/cache/**"],
        &["dist/**/*.js"],
    ];

    #[test]
    #[cfg(unix)]
    fn remote_result_with_links_inside_its_output_is_applied() {
        use std::os::unix::fs::symlink;

        for outputs in REMOTE_OUTPUTS {
            let temp = TempDir::new().unwrap();
            let cache = cache_in(&temp);
            let result = remote_artifact(&cache, "1", |app| {
                create_dir_all(app.join("sub")).unwrap();
                symlink("main.js", app.join("link.js")).unwrap();
                symlink("../main.js", app.join("sub/up.js")).unwrap();
            });

            assert!(
                apply_remote_with_outputs(&cache, "1", result, outputs),
                "{outputs:?}"
            );
            let app = cache.workspace_root.join("dist/app");
            assert_eq!(std::fs::read(app.join("link.js")).unwrap(), b"built");
            assert_eq!(std::fs::read(app.join("sub/up.js")).unwrap(), b"built");
            assert!(record_for(&cache, "1").is_some(), "{outputs:?}");
        }
    }

    #[test]
    #[cfg(unix)]
    fn remote_result_with_links_leaving_its_output_for_the_workspace_is_applied() {
        use std::os::unix::fs::symlink;

        for outputs in REMOTE_OUTPUTS {
            let temp = TempDir::new().unwrap();
            let cache = cache_in(&temp);
            let dep = cache.workspace_root.join("node_modules/dep");
            create_dir_all(&dep).unwrap();
            std::fs::write(dep.join("index.js"), b"installed").unwrap();
            let result = remote_artifact(&cache, "1", |app| {
                create_dir_all(app.join("externals")).unwrap();
                symlink(
                    "../../../node_modules/dep/index.js",
                    app.join("externals/dep-ebe9eae7.js"),
                )
                .unwrap();
            });

            assert!(
                apply_remote_with_outputs(&cache, "1", result, outputs),
                "{outputs:?}"
            );
            let link = cache
                .workspace_root
                .join("dist/app/externals/dep-ebe9eae7.js");
            assert_eq!(
                std::fs::read(link).ok().as_deref(),
                Some(b"installed".as_slice()),
                "{outputs:?}"
            );
            assert!(record_for(&cache, "1").is_some(), "{outputs:?}");
        }
    }

    #[test]
    #[cfg(unix)]
    fn remote_result_is_discarded_when_a_link_below_a_glob_root_leaves_the_workspace() {
        use std::os::unix::fs::symlink;

        let cases: [(&[&str], fn(&Path)); 3] = [
            (&["dist/app/**"], |app| {
                create_dir_all(app.join("sub")).unwrap();
                symlink("../../../../other.js", app.join("sub/out.js")).unwrap();
            }),
            (&["dist/app/**", "!dist/app/cache/**"], |app| {
                create_dir_all(app.join("sub")).unwrap();
                symlink("../../../../other.js", app.join("sub/out.js")).unwrap();
            }),
            (&["dist/**/*.js"], |app| {
                symlink("../../../other.js", app.join("out.js")).unwrap();
            }),
        ];

        for (outputs, plant) in cases {
            let name = format!("{outputs:?}");
            let temp = TempDir::new().unwrap();
            let cache = cache_in(&temp);
            let result = remote_artifact(&cache, "1", plant);

            assert!(
                !apply_remote_with_outputs(&cache, "1", result, outputs),
                "{name}"
            );
            assert_discarded(&cache, &name);
        }
    }

    #[test]
    #[cfg(unix)]
    fn remote_result_is_discarded_when_a_link_leaves_the_workspace() {
        use std::os::unix::fs::symlink;

        let cases: [(&str, fn(&Path)); 5] = [
            ("output itself", |app| {
                std::fs::remove_dir_all(app).unwrap();
                symlink("../..", app).unwrap();
            }),
            ("absolute", |app| symlink("/tmp", app.join("abs")).unwrap()),
            ("to the workspace root", |app| {
                symlink("../..", app.join("root")).unwrap()
            }),
            ("nested parent", |app| {
                create_dir_all(app.join("a/b")).unwrap();
                symlink("../../../../../other", app.join("a/b/up")).unwrap();
            }),
            ("through another link", |app| {
                create_dir_all(app.join("a/b/c")).unwrap();
                create_dir_all(app.join("a/x")).unwrap();
                symlink("../../x", app.join("a/b/c/l")).unwrap();
                symlink("l/../../..", app.join("a/b/c/esc")).unwrap();
            }),
        ];

        // A failed result is recorded without a restore, but a later local
        // hit would restore it.
        for code in [0, 1] {
            for (name, plant) in cases {
                let name = format!("{name} (code {code})");
                let temp = TempDir::new().unwrap();
                let cache = cache_in(&temp);
                let result = CachedResult {
                    code,
                    ..remote_artifact(&cache, "1", plant)
                };

                assert!(!apply_remote(&cache, "1", result), "{name}");
                assert_discarded(&cache, &name);
            }
        }
    }

    #[test]
    #[cfg(unix)]
    fn remote_result_is_discarded_when_a_link_leaves_the_workspace_below_an_output_with_parent_segments()
     {
        use std::os::unix::fs::symlink;

        let temp = TempDir::new().unwrap();
        let cache = cache_in(&temp);
        let result = remote_artifact(&cache, "1", |app: &Path| {
            create_dir_all(app.with_file_name("sub")).unwrap();
            symlink("../../../other", app.join("out")).unwrap();
        });

        assert!(!apply_remote_with_output(
            &cache,
            "1",
            result,
            "dist/sub/../app"
        ));
        assert_discarded(&cache, "parent segments");
    }

    #[test]
    #[cfg(unix)]
    fn remote_result_is_discarded_when_an_output_with_a_trailing_slash_is_a_link() {
        use std::os::unix::fs::symlink;

        let temp = TempDir::new().unwrap();
        let cache = cache_in(&temp);
        let elsewhere = temp.path().join("elsewhere");
        create_dir_all(&elsewhere).unwrap();
        let result = remote_artifact(&cache, "1", |app: &Path| {
            std::fs::remove_dir_all(app).unwrap();
            symlink(&elsewhere, app).unwrap();
        });

        assert!(!apply_remote_with_output(&cache, "1", result, "dist/app/"));
        assert_discarded(&cache, "trailing slash");
    }

    #[cfg(unix)]
    fn assert_discarded(cache: &NxCache, name: &str) {
        assert!(
            std::fs::symlink_metadata(cache.workspace_root.join("dist")).is_err(),
            "{name}: nothing is restored"
        );
        assert!(
            !cache.cache_path.join("1").exists(),
            "{name}: artifact removed"
        );
        assert_eq!(record_for(cache, "1"), None, "{name}: not recorded");
    }

    const NEXT_OUTPUTS: [&str; 2] = ["web/.next/**", "!web/.next/cache/**"];

    fn next_outputs() -> Vec<String> {
        NEXT_OUTPUTS.iter().map(|s| s.to_string()).collect()
    }

    /// Stores a build of `web` whose `.next/cache` is excluded, and returns
    /// the cache with its artifact directory.
    fn put_next_build(temp: &TempDir) -> (NxCache, PathBuf) {
        let cache = cache_in(temp);
        let next = cache.workspace_root.join("web/.next");
        create_dir_all(next.join("cache/webpack")).unwrap();
        write(next.join("BUILD_ID"), b"1").unwrap();
        write(next.join("cache/webpack/0.pack"), b"local").unwrap();
        record_task(&cache, "1");
        cache
            .put("1".to_string(), "log".to_string(), next_outputs(), 0)
            .unwrap();
        let artifact = cache.cache_path.join("1");
        (cache, artifact)
    }

    fn restore_next_build(cache: &mut NxCache) -> anyhow::Result<()> {
        let hit = cache.get("1".to_string()).unwrap().unwrap();
        cache.copy_files_from_cache(hit, next_outputs()).map(|_| ())
    }

    #[test]
    fn put_and_restore_leave_negated_outputs_alone() {
        let temp = TempDir::new().unwrap();
        let (mut cache, artifact) = put_next_build(&temp);
        assert!(artifact.join("web/.next/BUILD_ID").is_file());
        assert!(!artifact.join("web/.next/cache").exists());

        create_dir_all(artifact.join("web/.next/cache/webpack")).unwrap();
        write(artifact.join("web/.next/cache/webpack/other.pack"), b"x").unwrap();
        restore_next_build(&mut cache).unwrap();

        let webpack = cache.workspace_root.join("web/.next/cache/webpack");
        assert!(webpack.join("0.pack").is_file());
        assert!(!webpack.join("other.pack").exists());
    }

    #[test]
    fn restore_does_not_replace_a_directory_holding_negated_outputs_with_a_file() {
        let temp = TempDir::new().unwrap();
        let (mut cache, artifact) = put_next_build(&temp);
        write(artifact.join("web/.next/cache"), b"file").unwrap();

        assert!(restore_next_build(&mut cache).is_err());
        let pack = cache.workspace_root.join("web/.next/cache/webpack/0.pack");
        assert_eq!(std::fs::read(pack).unwrap(), b"local");
    }

    #[cfg(unix)]
    #[test]
    fn restore_does_not_replace_a_directory_holding_negated_outputs_with_a_link() {
        let temp = TempDir::new().unwrap();
        let (mut cache, artifact) = put_next_build(&temp);
        std::os::unix::fs::symlink("elsewhere", artifact.join("web/.next/cache")).unwrap();

        assert!(restore_next_build(&mut cache).is_err());
        let pack = cache.workspace_root.join("web/.next/cache/webpack/0.pack");
        assert_eq!(std::fs::read(pack).unwrap(), b"local");
    }

    #[test]
    fn restore_replaces_a_directory_without_negated_outputs() {
        let temp = TempDir::new().unwrap();
        let (mut cache, artifact) = put_next_build(&temp);
        let id = cache.workspace_root.join("web/.next/BUILD_ID");
        std::fs::remove_file(&id).unwrap();
        create_dir_all(id.join("stale")).unwrap();
        write(id.join("stale/file"), b"x").unwrap();

        restore_next_build(&mut cache).unwrap();
        assert_eq!(std::fs::read(&id).unwrap(), b"1");
        assert!(artifact.join("web/.next/BUILD_ID").is_file());
    }

    #[test]
    fn apply_remote_cache_results_strips_queries_and_clipboard_writes_from_terminal_output() {
        let temp = TempDir::new().unwrap();
        let mut cache = cache_in(&temp);
        record_task(&cache, "1");
        let outputs_path = temp.path().join("cache/1");
        create_dir_all(&outputs_path).unwrap();
        let artifact = CachedResult {
            code: 0,
            terminal_output: Some(
                "\x1b[32mPASS\x1b[0m\x1b]52;c;Y3VybA==\x07\x1b[c\x1b]11;?\x07 done\n".to_string(),
            ),
            outputs_path: outputs_path.to_str().unwrap().to_string(),
            size: None,
        };

        let replayed = cache
            .apply_remote_cache_results("1".to_string(), artifact, None)
            .unwrap()
            .expect("should apply");

        assert_eq!(replayed, "\x1b[32mPASS\x1b[0m done\n");
        let local_hit = cache.get("1".to_string()).unwrap().unwrap();
        assert_eq!(
            local_hit.terminal_output.as_deref(),
            Some(replayed.as_str())
        );
    }

    /// Two caches on one db, like two Nx processes, each with a 2000-byte
    /// output for `hashes` in the workspace. `other` evicts past 3000 bytes.
    fn caches_sharing_a_db(temp: &TempDir, hashes: &[&str]) -> (NxCache, NxCache) {
        let workspace = temp.path().join("workspace");
        let db = temp.path().join("test.db");
        let cache_dir = temp.path().join("cache");
        let uploader = cache_with(&workspace, &db, &cache_dir);
        let mut other = cache_with(&workspace, &db, &cache_dir);
        other.max_cache_size = 3000;
        for hash in hashes {
            let output = workspace.join("apps").join(hash);
            create_dir_all(&output).unwrap();
            std::fs::write(output.join("app.dll"), vec![0u8; 2000]).unwrap();
            record_task(&uploader, hash);
        }
        (uploader, other)
    }

    /// Stores `hash` from `cache` and makes it the oldest entry.
    fn put_oldest(cache: &NxCache, hash: &str) {
        cache
            .put(hash.into(), "log".into(), vec![format!("apps/{hash}")], 0)
            .unwrap();
        cache
            .db
            .lock()
            .unwrap()
            .execute(
                "UPDATE cache_outputs SET accessed_at = datetime('now', '-1 minute') WHERE hash = ?1",
                params![hash],
            )
            .unwrap();
    }

    fn put_next(cache: &NxCache) {
        cache
            .put("next".into(), "log".into(), vec!["apps/next".into()], 0)
            .unwrap();
    }

    #[test]
    fn size_eviction_skips_an_entry_another_process_pinned_for_upload() {
        let temp = TempDir::new().unwrap();
        let (uploader, other) = caches_sharing_a_db(&temp, &["uploading", "next"]);

        uploader
            .pin(vec!["uploading".into()], "upload".into())
            .unwrap();
        put_oldest(&uploader, "uploading");
        let uploaded = uploader.cache_path.join("uploading");
        let listed: Vec<_> = read_dir(&uploaded)
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .collect();

        other.pin(vec!["next".into()], "run".into()).unwrap();
        put_next(&other);
        for path in &listed {
            assert!(symlink_metadata(path).is_ok(), "{path:?} was evicted");
        }
        assert!(other.cache_path.join("next").exists());

        uploader
            .unpin(vec!["uploading".into()], "upload".into())
            .unwrap();
        other.unpin(vec!["next".into()], "run".into()).unwrap();
        other.remove_old_cache_records().unwrap();
        assert!(!uploaded.exists());
        assert!(other.cache_path.join("next").exists());
    }

    #[test]
    fn unpinning_leaves_another_holders_pin_in_place() {
        let temp = TempDir::new().unwrap();
        let (uploader, other) = caches_sharing_a_db(&temp, &["uploading", "next"]);

        uploader
            .pin(vec!["uploading".into()], "run".into())
            .unwrap();
        uploader
            .pin(vec!["uploading".into()], "upload".into())
            .unwrap();
        put_oldest(&uploader, "uploading");
        uploader
            .unpin(vec!["uploading".into()], "run".into())
            .unwrap();

        other.pin(vec!["next".into()], "run".into()).unwrap();
        put_next(&other);
        assert!(uploader.cache_path.join("uploading").exists());
    }

    #[test]
    fn size_eviction_takes_an_entry_whose_pin_outlived_its_lease() {
        let temp = TempDir::new().unwrap();
        let (uploader, other) = caches_sharing_a_db(&temp, &["uploading", "next"]);

        uploader
            .pin(vec!["uploading".into()], "upload".into())
            .unwrap();
        put_oldest(&uploader, "uploading");
        uploader
            .db
            .lock()
            .unwrap()
            .execute(
                "UPDATE cache_pins SET pinned_at = datetime('now', '-2 days')",
                [],
            )
            .unwrap();

        other.pin(vec!["next".into()], "run".into()).unwrap();
        put_next(&other);
        assert!(!uploader.cache_path.join("uploading").exists());
        assert!(other.cache_path.join("next").exists());
    }
}
