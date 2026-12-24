use crate::native::db::connection::NxDbConnection;
use napi::bindgen_prelude::External;
use rusqlite::{Row, params};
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
    pub key: String,
    pub header: String,
    pub record: String,
    pub stats: Option<String>,
    pub plugin_caches: String,
}

#[napi(object)]
pub struct NewPluginCacheEntry {
    pub id: String,
    pub slot: String,
    pub key: String,
    /// The only checkout the result holds in, when it names that checkout.
    pub only_root: Option<String>,
    pub header: String,
    pub record: String,
    pub result: String,
    pub workspace_root: String,
    pub stats: String,
    pub plugin_caches: String,
}

#[napi]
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
            "SELECT e.id, e.key, e.header, e.record, s.stats, b.plugin_caches
             FROM plugin_cache_baselines b
             JOIN plugin_cache_entries e ON e.id = b.entry_id
             LEFT JOIN plugin_cache_stats s ON s.entry_id = e.id AND s.workspace_root = b.workspace_root
             WHERE b.slot = ?1 AND b.workspace_root = ?2",
            params![slot, workspace_root],
            |row| {
                Ok(PluginCacheBaseline {
                    id: row.get(0)?,
                    key: row.get(1)?,
                    header: row.get(2)?,
                    record: row.get(3)?,
                    stats: row.get(4)?,
                    plugin_caches: row.get(5)?,
                })
            },
        )
    }

    /// Stores an entry and makes it the checkout's baseline.
    #[napi]
    pub fn store(&self, entry: NewPluginCacheEntry) -> anyhow::Result<()> {
        self.store_at(&entry, now())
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
        self.record_failure_at(&slot, &workspace_root, lasting, now())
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

    fn record_failure_at(
        &self,
        slot: &str,
        workspace_root: &str,
        lasting: bool,
        now: i64,
    ) -> anyhow::Result<()> {
        let db = self.db.lock().unwrap();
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

    fn store_at(&self, entry: &NewPluginCacheEntry, now: i64) -> anyhow::Result<()> {
        self.db.lock().unwrap().transaction_immediate(|tx| {
            // An upsert, because replacing the row would cascade to the stats
            // and baselines of other checkouts.
            tx.execute(
                "INSERT INTO plugin_cache_entries (id, slot, key, only_root, header, record, result, used_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
                 ON CONFLICT (id) DO UPDATE SET key = excluded.key, only_root = excluded.only_root,
                   header = excluded.header, record = excluded.record, result = excluded.result,
                   used_at = excluded.used_at",
                params![
                    entry.id,
                    entry.slot,
                    entry.key,
                    entry.only_root,
                    entry.header,
                    entry.record,
                    entry.result,
                    now
                ],
            )?;
            tx.execute(
                "INSERT OR REPLACE INTO plugin_cache_stats (entry_id, workspace_root, stats) VALUES (?1, ?2, ?3)",
                params![entry.id, entry.workspace_root, entry.stats],
            )?;
            tx.execute(
                "INSERT OR REPLACE INTO plugin_cache_baselines (slot, workspace_root, entry_id, plugin_caches)
                 VALUES (?1, ?2, ?3, ?4)",
                params![entry.slot, entry.workspace_root, entry.id, entry.plugin_caches],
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
                params![entry.slot, entry.id, MAX_ENTRIES_PER_SLOT],
            )?;
            Ok(())
        })
    }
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

    fn cache() -> PluginCache {
        let db = External::new(Arc::new(Mutex::new(NxDbConnection::new(
            Connection::open_in_memory().unwrap(),
        ))));
        PluginCache::new(&db).unwrap()
    }

    fn entry(id: &str, workspace_root: &str) -> NewPluginCacheEntry {
        NewPluginCacheEntry {
            id: id.into(),
            slot: "slot".into(),
            key: "key".into(),
            only_root: None,
            header: "{}".into(),
            record: format!("record {id}"),
            result: format!("result {id}"),
            workspace_root: workspace_root.into(),
            stats: format!("stats {workspace_root}"),
            plugin_caches: "[]".into(),
        }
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
        cache.store(entry("one", "/a")).unwrap();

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
        cache.store(entry("one", "/a")).unwrap();
        cache.store(entry("one", "/b")).unwrap();

        assert_eq!(baseline(&cache, "/a").as_deref(), Some("one"));
        let record = cache.record("one".into(), "/a".into()).unwrap().unwrap();
        assert_eq!(record.stats.as_deref(), Some("stats /a"));
    }

    #[test]
    fn keeps_an_entry_that_names_a_checkout_to_it() {
        let cache = cache();
        cache
            .store(NewPluginCacheEntry {
                only_root: Some("/a".into()),
                ..entry("one", "/a")
            })
            .unwrap();

        assert_eq!(ids(&cache, "/a"), ["one"]);
        assert!(ids(&cache, "/b").is_empty());
    }

    #[test]
    fn offers_the_entries_a_checkout_used_first() {
        let cache = cache();
        cache.store_at(&entry("old", "/a"), 100).unwrap();
        cache.store_at(&entry("new", "/b"), 200).unwrap();

        assert_eq!(ids(&cache, "/a"), ["old", "new"]);
        assert_eq!(ids(&cache, "/c"), ["new", "old"]);
    }

    #[test]
    fn forgetting_a_baseline_leaves_entries_and_other_checkouts() {
        let cache = cache();
        cache.store(entry("one", "/a")).unwrap();
        cache.store(entry("one", "/b")).unwrap();
        cache.forget_baseline("slot".into(), "/a".into()).unwrap();

        assert_eq!(baseline(&cache, "/a"), None);
        assert_eq!(baseline(&cache, "/b").as_deref(), Some("one"));
        assert_eq!(ids(&cache, "/a"), ["one"]);
    }

    #[test]
    fn evicts_the_least_recently_used_entry_with_its_baselines() {
        let cache = cache();
        for i in 0..MAX_ENTRIES_PER_SLOT {
            cache
                .store_at(&entry(&i.to_string(), &format!("/{i}")), i)
                .unwrap();
        }
        let later = USED_AT_PRECISION_SECS + 100;
        cache.mark_used_at("0", "/0", None, later).unwrap();
        cache.store_at(&entry("next", "/next"), later).unwrap();

        let kept = ids(&cache, "/other");
        assert_eq!(kept.len() as i64, MAX_ENTRIES_PER_SLOT);
        assert!(kept.contains(&"0".to_string()));
        assert!(!kept.contains(&"1".to_string()));
        assert_eq!(baseline(&cache, "/1"), None);
    }

    #[test]
    fn evicts_entries_of_any_slot_that_went_unused() {
        let cache = cache();
        cache.store_at(&entry("one", "/a"), 0).unwrap();
        cache
            .store_at(
                &NewPluginCacheEntry {
                    slot: "other".into(),
                    ..entry("two", "/a")
                },
                MAX_UNUSED_SECS + 1,
            )
            .unwrap();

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

        cache.store(entry("id", "/a")).unwrap();
        assert_eq!((holds_off("/a"), holds_off("/b")), (false, true));
    }

    #[test]
    fn holds_off_longer_once_a_failure_repeats_or_lasts() {
        let cache = cache();
        let holds_off = |slot: &str, at: i64| cache.holds_off_at(slot, "/a", at).unwrap();
        cache.record_failure_at("slot", "/a", false, 0).unwrap();
        assert!(holds_off("slot", FIRST_FAILURE_HOLD_SECS - 1));
        assert!(!holds_off("slot", FIRST_FAILURE_HOLD_SECS));

        cache.record_failure_at("slot", "/a", false, 0).unwrap();
        cache.record_failure_at("lasting", "/a", true, 0).unwrap();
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
