use crate::native::db::connection::NxDbConnection;
use crate::native::hasher::hash_array;
use crate::native::plugins::recording::{
    CallTrace, RecordedPaths, RecordingDirs, RecordingOptions, record_call,
};
use napi::Env;
use napi::bindgen_prelude::{External, PromiseRaw};
use rusqlite::{Row, params};
use std::future::Future;
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

/// Plugin results, shared by every checkout of a workspace.
///
/// An entry describes its inputs in terms that hold in any checkout. What only
/// one checkout can say is kept per checkout: the stats its files had, and the
/// entry its plugin's own cache files were left by.
pub const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS plugin_cache_entries (
    id TEXT PRIMARY KEY NOT NULL,
    slot TEXT NOT NULL,
    key TEXT NOT NULL,
    only_root TEXT,
    header TEXT NOT NULL,
    record TEXT NOT NULL,
    result TEXT NOT NULL,
    used_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS plugin_cache_entries_slot ON plugin_cache_entries (slot, used_at);
CREATE INDEX IF NOT EXISTS plugin_cache_entries_used_at ON plugin_cache_entries (used_at);
CREATE TABLE IF NOT EXISTS plugin_cache_stats (
    entry_id TEXT NOT NULL REFERENCES plugin_cache_entries (id) ON DELETE CASCADE,
    workspace_root TEXT NOT NULL,
    stats TEXT NOT NULL,
    PRIMARY KEY (entry_id, workspace_root)
);
CREATE TABLE IF NOT EXISTS plugin_cache_baselines (
    slot TEXT NOT NULL,
    workspace_root TEXT NOT NULL,
    entry_id TEXT NOT NULL REFERENCES plugin_cache_entries (id) ON DELETE CASCADE,
    plugin_caches TEXT NOT NULL,
    PRIMARY KEY (slot, workspace_root)
);
CREATE INDEX IF NOT EXISTS plugin_cache_baselines_entry ON plugin_cache_baselines (entry_id);
CREATE TABLE IF NOT EXISTS plugin_cache_failures (
    slot TEXT NOT NULL,
    workspace_root TEXT NOT NULL,
    failures INTEGER NOT NULL,
    failed_at INTEGER NOT NULL,
    PRIMARY KEY (slot, workspace_root)
);
";

/// Entries kept per slot, so checkouts on different branches keep theirs.
const MAX_ENTRIES_PER_SLOT: i64 = 32;
const MAX_UNUSED_SECS: i64 = 7 * 24 * 60 * 60;
/// How long to wait before another attempt after one failure, which a file edited
/// meanwhile can cause, and after more.
const FIRST_FAILURE_HOLD_SECS: i64 = 10 * 60;
const FAILURES_HOLD_SECS: i64 = 24 * 60 * 60;
/// How stale `used_at` may get, so most hits write nothing.
const USED_AT_PRECISION_SECS: i64 = 60 * 60;

/// What decides whether an entry is worth checking against the disk.
#[napi(object)]
pub struct PluginCacheCandidate {
    pub id: String,
    pub key: String,
    pub header: String,
}

#[napi(object)]
pub struct PluginCacheRecord {
    pub record: String,
    /// The stats `workspace_root` saw, or `null` when it never used the entry.
    pub stats: Option<String>,
}

/// The entry a checkout's plugin cache files were last left by.
#[napi(object)]
pub struct PluginCacheBaseline {
    pub id: String,
    pub header: String,
    pub record: String,
    pub plugin_caches: String,
}

#[napi(object)]
pub struct NewPluginCacheEntry {
    pub slot: String,
    pub key: String,
    /// The only checkout the result holds in, when it names that checkout.
    pub only_root: Option<String>,
    pub header: String,
    /// A JSON object of what the record holds besides the paths.
    pub extra: String,
    pub result: String,
    pub workspace_root: String,
    pub plugin_caches: String,
    /// Whether to note a failure when it cannot be stored, as `recordFailure` does.
    pub first_attempt: bool,
}

/// The stamp of an entry that was stored, or why it was not.
#[napi(object)]
pub struct StoredPluginEntry {
    pub stamp: Option<String>,
    pub refused: Option<String>,
}

/// Names what an entry holds, so a result derived from it can key on it.
#[napi]
pub fn plugin_entry_stamp(key: String, record: String) -> String {
    hash_array(vec![Some(key), Some(record)])
}

#[napi]
#[derive(Clone)]
pub struct PluginCache {
    db: Arc<Mutex<NxDbConnection>>,
}

#[napi]
impl PluginCache {
    #[napi(constructor)]
    pub fn new(
        #[napi(ts_arg_type = "ExternalObject<NxDbConnection>")] db: &External<
            Arc<Mutex<NxDbConnection>>,
        >,
    ) -> anyhow::Result<Self> {
        let connection = db.lock().unwrap();
        connection.pragma_update(None, "foreign_keys", "ON")?;
        connection.execute_batch(SCHEMA)?;
        drop(connection);
        Ok(Self { db: Arc::clone(db) })
    }

    /// The slot's entries `workspace_root` may use: those it has used first,
    /// then the most recently used.
    #[napi]
    pub fn candidates(
        &self,
        slot: String,
        workspace_root: String,
    ) -> anyhow::Result<Vec<PluginCacheCandidate>> {
        self.db.lock().unwrap().query_map(
            "SELECT e.id, e.key, e.header FROM plugin_cache_entries e
             LEFT JOIN plugin_cache_stats s ON s.entry_id = e.id AND s.workspace_root = ?2
             WHERE e.slot = ?1 AND (e.only_root IS NULL OR e.only_root = ?2)
             ORDER BY s.entry_id IS NULL, e.used_at DESC, e.rowid DESC",
            params![slot, workspace_root],
            |row: &Row| {
                Ok(PluginCacheCandidate {
                    id: row.get(0)?,
                    key: row.get(1)?,
                    header: row.get(2)?,
                })
            },
        )
    }

    #[napi]
    pub fn record(
        &self,
        id: String,
        workspace_root: String,
    ) -> anyhow::Result<Option<PluginCacheRecord>> {
        self.db.lock().unwrap().query_row(
            "SELECT e.record, s.stats FROM plugin_cache_entries e
             LEFT JOIN plugin_cache_stats s ON s.entry_id = e.id AND s.workspace_root = ?2
             WHERE e.id = ?1",
            params![id, workspace_root],
            |row| {
                Ok(PluginCacheRecord {
                    record: row.get(0)?,
                    stats: row.get(1)?,
                })
            },
        )
    }

    #[napi]
    pub fn result(&self, id: String) -> anyhow::Result<Option<String>> {
        self.db.lock().unwrap().query_row(
            "SELECT result FROM plugin_cache_entries WHERE id = ?1",
            params![id],
            |row| row.get(0),
        )
    }

    /// Notes that `workspace_root` used the entry, with the stats it took on.
    #[napi]
    pub fn mark_used(
        &self,
        id: String,
        workspace_root: String,
        stats: Option<String>,
    ) -> anyhow::Result<()> {
        self.mark_used_at(&id, &workspace_root, stats.as_deref(), now())
    }

    #[napi]
    pub fn baseline(
        &self,
        slot: String,
        workspace_root: String,
    ) -> anyhow::Result<Option<PluginCacheBaseline>> {
        self.db.lock().unwrap().query_row(
            "SELECT e.id, e.header, e.record, b.plugin_caches
             FROM plugin_cache_baselines b
             JOIN plugin_cache_entries e ON e.id = b.entry_id
             WHERE b.slot = ?1 AND b.workspace_root = ?2",
            params![slot, workspace_root],
            |row| {
                Ok(PluginCacheBaseline {
                    id: row.get(0)?,
                    header: row.get(1)?,
                    record: row.get(2)?,
                    plugin_caches: row.get(3)?,
                })
            },
        )
    }

    /// Fingerprints what the call that gave the entry touched and stores it, off this
    /// thread, as the checkout's baseline. `finishRecordings` waits for it.
    #[napi(ts_return_type = "Promise<StoredPluginEntry>")]
    pub fn store<'env>(
        &self,
        env: &'env Env,
        entry: NewPluginCacheEntry,
        trace: &CallTrace,
        options: RecordingOptions,
        dirs: RecordingDirs,
    ) -> napi::Result<PromiseRaw<'env, StoredPluginEntry>> {
        let stored = self.record_and_store(entry, trace, options, dirs)?;
        env.spawn_future(async move { stored.await.map_err(|e| e.into()) })
    }

    /// Whether this checkout's last attempts could not be stored, too recently to
    /// try again.
    #[napi]
    pub fn holds_off(&self, slot: String, workspace_root: String) -> anyhow::Result<bool> {
        self.holds_off_at(&slot, &workspace_root, now())
    }

    /// Notes an attempt that could not be stored, or with `lasting` one that never
    /// will be. Storing an entry clears them.
    #[napi]
    pub fn record_failure(
        &self,
        slot: String,
        workspace_root: String,
        lasting: bool,
    ) -> anyhow::Result<()> {
        record_failure_at(&self.db, &slot, &workspace_root, lasting, now())
    }

    /// Drops the checkout's baseline. The slot's entries still hold.
    #[napi]
    pub fn forget_baseline(&self, slot: String, workspace_root: String) -> anyhow::Result<()> {
        self.db.lock().unwrap().execute(
            "DELETE FROM plugin_cache_baselines WHERE slot = ?1 AND workspace_root = ?2",
            params![slot, workspace_root],
        )?;
        Ok(())
    }
}

impl PluginCache {
    /// `store`, for Rust. The recording is under way once this returns, and
    /// `finishRecordings` waits for it while the future runs.
    pub(crate) fn record_and_store(
        &self,
        entry: NewPluginCacheEntry,
        trace: &CallTrace,
        options: RecordingOptions,
        dirs: RecordingDirs,
    ) -> anyhow::Result<impl Future<Output = anyhow::Result<StoredPluginEntry>> + Send + use<>>
    {
        let db = Arc::clone(&self.db);
        let (in_flight, recorded) = record_call(trace, options, dirs)?;
        Ok(async move {
            let _in_flight = in_flight;
            let recorded = recorded.await;
            tokio::task::spawn_blocking(move || {
                let attempt = entry
                    .first_attempt
                    .then(|| (entry.slot.clone(), entry.workspace_root.clone()));
                let stored = recorded
                    .map_err(|_| anyhow::anyhow!("the plugin recorder stopped"))
                    .and_then(|recorded| store_recorded(&db, &recorded, entry));
                // Here, because a process that exits may never see the answer.
                if !matches!(&stored, Ok(stored) if stored.stamp.is_some())
                    && let Some((slot, workspace_root)) = attempt
                {
                    record_failure_at(&db, &slot, &workspace_root, false, now())?;
                }
                stored
            })
            .await?
        })
    }

    fn holds_off_at(&self, slot: &str, workspace_root: &str, now: i64) -> anyhow::Result<bool> {
        let last = self.db.lock().unwrap().query_row(
            "SELECT failures, failed_at FROM plugin_cache_failures
             WHERE slot = ?1 AND workspace_root = ?2",
            params![slot, workspace_root],
            |row| Ok((row.get::<_, u32>(0)?, row.get::<_, i64>(1)?)),
        )?;
        Ok(last.is_some_and(|(failures, failed_at)| {
            let hold = if failures == 1 {
                FIRST_FAILURE_HOLD_SECS
            } else {
                FAILURES_HOLD_SECS
            };
            now - failed_at < hold
        }))
    }

    fn mark_used_at(
        &self,
        id: &str,
        workspace_root: &str,
        stats: Option<&str>,
        now: i64,
    ) -> anyhow::Result<()> {
        let db = self.db.lock().unwrap();
        if let Some(stats) = stats {
            // Selecting from the entry skips one evicted since it was read.
            db.execute(
                "INSERT OR REPLACE INTO plugin_cache_stats (entry_id, workspace_root, stats)
                 SELECT id, ?2, ?3 FROM plugin_cache_entries WHERE id = ?1",
                params![id, workspace_root, stats],
            )?;
        }
        let is_stale = db
            .query_row(
                "SELECT 1 FROM plugin_cache_entries WHERE id = ?1 AND used_at <= ?2",
                params![id, now - USED_AT_PRECISION_SECS],
                |_| Ok(()),
            )?
            .is_some();
        if is_stale {
            db.execute(
                "UPDATE plugin_cache_entries SET used_at = ?2 WHERE id = ?1",
                params![id, now],
            )?;
        }
        Ok(())
    }
}

fn record_failure_at(
    db: &Mutex<NxDbConnection>,
    slot: &str,
    workspace_root: &str,
    lasting: bool,
    now: i64,
) -> anyhow::Result<()> {
    let db = db.lock().unwrap();
    db.execute(
        "DELETE FROM plugin_cache_failures WHERE failed_at < ?1",
        params![now - MAX_UNUSED_SECS],
    )?;
    db.execute(
        "INSERT INTO plugin_cache_failures (slot, workspace_root, failures, failed_at)
         VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT (slot, workspace_root) DO UPDATE
           SET failures = failures + excluded.failures, failed_at = excluded.failed_at",
        params![slot, workspace_root, if lasting { 2 } else { 1 }, now],
    )?;
    Ok(())
}

fn store_recorded(
    db: &Mutex<NxDbConnection>,
    recorded: &RecordedPaths,
    mut entry: NewPluginCacheEntry,
) -> anyhow::Result<StoredPluginEntry> {
    if let Some(refused) = recorded.refused() {
        return Ok(StoredPluginEntry {
            stamp: None,
            refused: Some(refused.to_string()),
        });
    }
    entry.result = recorded.with_processed(entry.result)?;
    let record = recorded.record(&entry.extra);
    let stamp = plugin_entry_stamp(entry.key.clone(), record.clone());
    // The result counts, because it lists the files each checkout processed.
    let id = hash_array(vec![
        Some(entry.slot.clone()),
        Some(stamp.clone()),
        Some(entry.only_root.clone().unwrap_or_default()),
        Some(entry.result.clone()),
    ]);
    store_at(db, &id, &record, recorded.stats(), &entry, now())?;
    Ok(StoredPluginEntry {
        stamp: Some(stamp),
        refused: None,
    })
}

fn store_at(
    db: &Mutex<NxDbConnection>,
    id: &str,
    record: &str,
    stats: &str,
    entry: &NewPluginCacheEntry,
    now: i64,
) -> anyhow::Result<()> {
    db.lock().unwrap().transaction_immediate(|tx| {
        // An upsert, because replacing the row would cascade to the stats
        // and baselines of other checkouts.
        tx.execute(
            "INSERT INTO plugin_cache_entries (id, slot, key, only_root, header, record, result, used_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
             ON CONFLICT (id) DO UPDATE SET key = excluded.key, only_root = excluded.only_root,
               header = excluded.header, record = excluded.record, result = excluded.result,
               used_at = excluded.used_at",
            params![
                id,
                entry.slot,
                entry.key,
                entry.only_root,
                entry.header,
                record,
                entry.result,
                now
            ],
        )?;
        tx.execute(
            "INSERT OR REPLACE INTO plugin_cache_stats (entry_id, workspace_root, stats) VALUES (?1, ?2, ?3)",
            params![id, entry.workspace_root, stats],
        )?;
        tx.execute(
            "INSERT OR REPLACE INTO plugin_cache_baselines (slot, workspace_root, entry_id, plugin_caches)
             VALUES (?1, ?2, ?3, ?4)",
            params![entry.slot, entry.workspace_root, id, entry.plugin_caches],
        )?;
        tx.execute(
            "DELETE FROM plugin_cache_failures WHERE slot = ?1 AND workspace_root = ?2",
            params![entry.slot, entry.workspace_root],
        )?;
        tx.execute(
            "DELETE FROM plugin_cache_entries WHERE used_at < ?1",
            params![now - MAX_UNUSED_SECS],
        )?;
        tx.execute(
            "DELETE FROM plugin_cache_entries WHERE slot = ?1 AND id != ?2 AND id NOT IN (
               SELECT id FROM plugin_cache_entries WHERE slot = ?1
               ORDER BY used_at DESC, rowid DESC LIMIT ?3)",
            params![entry.slot, id, MAX_ENTRIES_PER_SLOT],
        )?;
        Ok(())
    })
}

fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_secs() as i64)
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;

    impl PluginCache {
        pub(crate) fn for_tests() -> Self {
            let db = External::new(Arc::new(Mutex::new(NxDbConnection::new(
                Connection::open_in_memory().unwrap(),
            ))));
            Self::new(&db).unwrap()
        }
    }

    fn cache() -> PluginCache {
        PluginCache::for_tests()
    }

    /// An entry's id and the rest of it.
    fn entry(id: &str, workspace_root: &str) -> (String, NewPluginCacheEntry) {
        let entry = NewPluginCacheEntry {
            slot: "slot".into(),
            key: "key".into(),
            only_root: None,
            header: "{}".into(),
            extra: "{}".into(),
            result: format!("result {id}"),
            workspace_root: workspace_root.into(),
            plugin_caches: "[]".into(),
            first_attempt: true,
        };
        (id.into(), entry)
    }

    fn store(cache: &PluginCache, (id, entry): (String, NewPluginCacheEntry), now: i64) {
        let stats = format!("stats {}", entry.workspace_root);
        store_at(&cache.db, &id, &format!("record {id}"), &stats, &entry, now).unwrap();
    }

    fn ids(cache: &PluginCache, workspace_root: &str) -> Vec<String> {
        cache
            .candidates("slot".into(), workspace_root.into())
            .unwrap()
            .into_iter()
            .map(|candidate| candidate.id)
            .collect()
    }

    fn baseline(cache: &PluginCache, workspace_root: &str) -> Option<String> {
        cache
            .baseline("slot".into(), workspace_root.into())
            .unwrap()
            .map(|baseline| baseline.id)
    }

    #[test]
    fn shares_entries_but_not_stats_or_baselines() {
        let cache = cache();
        store(&cache, entry("one", "/a"), now());

        assert_eq!(ids(&cache, "/b"), ["one"]);
        let record = cache.record("one".into(), "/b".into()).unwrap().unwrap();
        assert_eq!(record.record, "record one");
        assert_eq!(record.stats, None);
        assert_eq!(baseline(&cache, "/b"), None);
        assert_eq!(baseline(&cache, "/a").as_deref(), Some("one"));
    }

    #[test]
    fn storing_an_entry_again_keeps_what_other_checkouts_recorded() {
        let cache = cache();
        store(&cache, entry("one", "/a"), now());
        store(&cache, entry("one", "/b"), now());

        assert_eq!(baseline(&cache, "/a").as_deref(), Some("one"));
        let record = cache.record("one".into(), "/a".into()).unwrap().unwrap();
        assert_eq!(record.stats.as_deref(), Some("stats /a"));
    }

    #[test]
    fn keeps_an_entry_that_names_a_checkout_to_it() {
        let cache = cache();
        store(
            &cache,
            (
                "one".into(),
                NewPluginCacheEntry {
                    only_root: Some("/a".into()),
                    ..entry("one", "/a").1
                },
            ),
            now(),
        );

        assert_eq!(ids(&cache, "/a"), ["one"]);
        assert!(ids(&cache, "/b").is_empty());
    }

    #[test]
    fn offers_the_entries_a_checkout_used_first() {
        let cache = cache();
        store(&cache, entry("old", "/a"), 100);
        store(&cache, entry("new", "/b"), 200);

        assert_eq!(ids(&cache, "/a"), ["old", "new"]);
        assert_eq!(ids(&cache, "/c"), ["new", "old"]);
    }

    #[test]
    fn forgetting_a_baseline_leaves_entries_and_other_checkouts() {
        let cache = cache();
        store(&cache, entry("one", "/a"), now());
        store(&cache, entry("one", "/b"), now());
        cache.forget_baseline("slot".into(), "/a".into()).unwrap();

        assert_eq!(baseline(&cache, "/a"), None);
        assert_eq!(baseline(&cache, "/b").as_deref(), Some("one"));
        assert_eq!(ids(&cache, "/a"), ["one"]);
    }

    #[test]
    fn evicts_the_least_recently_used_entry_with_its_baselines() {
        let cache = cache();
        for i in 0..MAX_ENTRIES_PER_SLOT {
            store(&cache, entry(&i.to_string(), &format!("/{i}")), i);
        }
        let later = USED_AT_PRECISION_SECS + 100;
        cache.mark_used_at("0", "/0", None, later).unwrap();
        store(&cache, entry("next", "/next"), later);

        let kept = ids(&cache, "/other");
        assert_eq!(kept.len() as i64, MAX_ENTRIES_PER_SLOT);
        assert!(kept.contains(&"0".to_string()));
        assert!(!kept.contains(&"1".to_string()));
        assert_eq!(baseline(&cache, "/1"), None);
    }

    #[test]
    fn evicts_entries_of_any_slot_that_went_unused() {
        let cache = cache();
        store(&cache, entry("one", "/a"), 0);
        store(
            &cache,
            (
                "two".into(),
                NewPluginCacheEntry {
                    slot: "other".into(),
                    ..entry("two", "/a").1
                },
            ),
            MAX_UNUSED_SECS + 1,
        );

        assert!(ids(&cache, "/a").is_empty());
    }

    #[test]
    fn holds_off_per_checkout_until_an_entry_is_stored() {
        let cache = cache();
        let holds_off = |root: &str| cache.holds_off("slot".into(), root.into()).unwrap();
        for root in ["/a", "/b"] {
            cache
                .record_failure("slot".into(), root.into(), true)
                .unwrap();
        }
        assert_eq!(
            (holds_off("/a"), holds_off("/b"), holds_off("/c")),
            (true, true, false)
        );

        store(&cache, entry("id", "/a"), now());
        assert_eq!((holds_off("/a"), holds_off("/b")), (false, true));
    }

    #[test]
    fn holds_off_longer_once_a_failure_repeats_or_lasts() {
        let cache = cache();
        let holds_off = |slot: &str, at: i64| cache.holds_off_at(slot, "/a", at).unwrap();
        let fail = |slot: &str, lasting: bool| {
            record_failure_at(&cache.db, slot, "/a", lasting, 0).unwrap();
        };
        fail("slot", false);
        assert!(holds_off("slot", FIRST_FAILURE_HOLD_SECS - 1));
        assert!(!holds_off("slot", FIRST_FAILURE_HOLD_SECS));

        fail("slot", false);
        fail("lasting", true);
        for slot in ["slot", "lasting"] {
            assert!(holds_off(slot, FAILURES_HOLD_SECS - 1));
            assert!(!holds_off(slot, FAILURES_HOLD_SECS));
        }
    }

    #[test]
    fn using_an_evicted_entry_does_nothing() {
        let cache = cache();
        cache
            .mark_used("gone".into(), "/a".into(), Some("stats".into()))
            .unwrap();

        assert!(cache.record("gone".into(), "/a".into()).unwrap().is_none());
    }
}
