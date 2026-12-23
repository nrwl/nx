use std::collections::HashMap;
use std::ffi::OsString;
use std::fs::{File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::Context;
use napi::Env;
use napi::bindgen_prelude::{
    Either, Function, JsObjectValue, Object, ObjectFinalize, ObjectRef, Undefined, Unknown,
};
use rusqlite::{Connection, OpenFlags, OptionalExtension, TransactionBehavior, params};
use tracing::debug;

use crate::native::db::connection::NxDbConnection;
use crate::native::db::{db_path, live_db_connection};

/// The database's name, and the directory its caches are named under in a
/// worker's read log.
#[napi]
pub const PLUGIN_CACHE_DB_NAME: &str = "local-plugin-cache";

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS plugin_cache_rows (
    cache TEXT NOT NULL,
    key TEXT NOT NULL,
    value TEXT NOT NULL,
    used_at INTEGER NOT NULL,
    PRIMARY KEY (cache, key)
);
CREATE INDEX IF NOT EXISTS plugin_cache_rows_used_at ON plugin_cache_rows (used_at);
CREATE TABLE IF NOT EXISTS plugin_cache_stamps (
    cache TEXT PRIMARY KEY NOT NULL,
    stamp TEXT NOT NULL
);
";

const MAX_UNUSED_SECS: i64 = 7 * 24 * 60 * 60;
/// How stale `used_at` may get, so most builds write nothing.
const USED_AT_PRECISION_SECS: i64 = 24 * 60 * 60;
const BUSY_TIMEOUT: Duration = Duration::from_secs(5);

/// One plugin cache's rows in its directory's database.
struct Store {
    db: Arc<Mutex<NxDbConnection>>,
    cache: String,
}

struct StoredRow {
    value: String,
    used_at: i64,
}

impl Store {
    fn open(directory: &Path, cache: &str) -> anyhow::Result<Self> {
        let db = live_db_connection(
            directory.to_path_buf(),
            Some(PLUGIN_CACHE_DB_NAME.to_string()),
        )?;
        Self::new(db, cache)
    }

    fn new(db: Arc<Mutex<NxDbConnection>>, cache: &str) -> anyhow::Result<Self> {
        let store = Self {
            db,
            cache: cache.to_string(),
        };
        store.with_connection(|conn| {
            conn.busy_timeout(BUSY_TIMEOUT)?;
            // A temporary file would show up among the files a traced plugin read.
            conn.pragma_update(None, "temp_store", "MEMORY")?;
            conn.execute_batch(SCHEMA)
        })?;
        Ok(store)
    }

    /// Skips `NxDbConnection`'s own retries, which can wait for minutes.
    fn with_connection<T>(
        &self,
        run: impl FnOnce(&mut Connection) -> rusqlite::Result<T>,
    ) -> anyhow::Result<T> {
        let mut db = self.db.lock().unwrap_or_else(|e| e.into_inner());
        let conn = db.conn.as_mut().context("the database is closed")?;
        Ok(run(conn)?)
    }

    fn row(&self, key: &str) -> anyhow::Result<Option<StoredRow>> {
        self.with_connection(|conn| {
            conn.prepare_cached(
                "SELECT value, used_at FROM plugin_cache_rows WHERE cache = ?1 AND key = ?2",
            )?
            .query_row(params![self.cache, key], |row| {
                Ok(StoredRow {
                    value: row.get(0)?,
                    used_at: row.get(1)?,
                })
            })
            .optional()
        })
    }

    fn save(&self, rows: &[(String, String)], used: &[String], now: i64) -> anyhow::Result<()> {
        self.with_connection(|conn| {
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
            {
                let mut insert = tx.prepare_cached(
                    "INSERT OR REPLACE INTO plugin_cache_rows (cache, key, value, used_at)
                     VALUES (?1, ?2, ?3, ?4)",
                )?;
                for (key, value) in rows {
                    insert.execute(params![self.cache, key, value, now])?;
                }
                let mut touch = tx.prepare_cached(
                    "UPDATE plugin_cache_rows SET used_at = ?3 WHERE cache = ?1 AND key = ?2",
                )?;
                for key in used {
                    touch.execute(params![self.cache, key, now])?;
                }
            }
            if !rows.is_empty() {
                // Random, because a count would repeat once the database is deleted.
                tx.execute(
                    "INSERT OR REPLACE INTO plugin_cache_stamps (cache, stamp)
                     VALUES (?1, hex(randomblob(16)))",
                    params![self.cache],
                )?;
            }
            tx.execute(
                "DELETE FROM plugin_cache_rows WHERE used_at < ?1",
                params![now - MAX_UNUSED_SECS],
            )?;
            tx.commit()
        })
    }
}

fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_secs() as i64)
}

/// The log of what a traced plugin worker reads. SQLite hides which cache a
/// call used, so the cache reports itself there.
struct ReadLog(OnceLock<Option<OsString>>);

static READ_LOG: ReadLog = ReadLog(OnceLock::new());

impl ReadLog {
    fn path(&self) -> Option<&OsString> {
        self.0
            .get_or_init(|| std::env::var_os("FSTRACE_OUT").filter(|path| !path.is_empty()))
            .as_ref()
    }

    fn append(&self, line: &str) -> std::io::Result<()> {
        static FILE: Mutex<Option<File>> = Mutex::new(None);
        let Some(path) = self.path() else {
            return Ok(());
        };
        let mut file = FILE.lock().unwrap_or_else(|e| e.into_inner());
        if file.is_none() {
            *file = Some(OpenOptions::new().append(true).open(path)?);
        }
        match file.as_mut() {
            Some(file) => file.write_all(line.as_bytes()),
            None => Ok(()),
        }
    }
}

enum Held {
    /// Set in this process.
    Set { saved: bool },
    /// Loaded from the database.
    Loaded { used_at: i64, used: bool },
}

/// A plugin's results, kept between graph builds.
///
/// A database that cannot be used reads as an empty cache, so it never fails
/// the graph.
#[napi(custom_finalize)]
pub struct PluginCache {
    directory: PathBuf,
    name: String,
    store: Option<Option<Store>>,
    held: HashMap<String, Held>,
    /// The JS values of `held`, by key.
    values: ObjectRef,
}

#[napi]
impl PluginCache {
    /// `cachePath` names the cache. Its directory holds the database.
    #[napi(constructor)]
    pub fn new(env: Env, cache_path: String) -> napi::Result<Self> {
        // Connections are kept by directory, so a relative one must not outlive a chdir.
        let path = std::path::absolute(&cache_path).unwrap_or_else(|_| cache_path.into());
        Ok(Self {
            directory: path.parent().unwrap_or(Path::new("")).to_path_buf(),
            name: path
                .file_name()
                .map(|name| name.to_string_lossy().into_owned())
                .unwrap_or_default(),
            store: None,
            held: HashMap::new(),
            values: Object::new(&env)?.create_ref()?,
        })
    }

    #[napi(ts_generic_types = "T", ts_return_type = "T | undefined")]
    pub fn get<'env>(
        &mut self,
        env: &'env Env,
        key: String,
    ) -> napi::Result<Either<Unknown<'env>, Undefined>> {
        if !self.find(env, &key)? {
            return Ok(Either::B(()));
        }
        if let Some(Held::Loaded { used, .. }) = self.held.get_mut(&key) {
            *used = true;
        }
        Ok(Either::A(
            self.values.get_value(env)?.get_named_property(&key)?,
        ))
    }

    /// Does not count as using the entry.
    #[napi]
    pub fn has(&mut self, env: Env, key: String) -> napi::Result<bool> {
        self.find(&env, &key)
    }

    #[napi]
    pub fn set(&mut self, env: Env, key: String, value: Unknown) -> napi::Result<()> {
        self.values
            .get_value(&env)?
            .set_named_property(&key, value)?;
        self.held.insert(key, Held::Set { saved: false });
        Ok(())
    }

    /// Saves what was set, and what was used so it is kept. Entries no build
    /// used for a week are deleted.
    #[napi]
    pub fn write_to_disk(&mut self, env: Env) -> napi::Result<()> {
        let now = now();
        let values = self.values.get_value(&env)?;
        let mut rows = vec![];
        let mut used_keys = vec![];
        for (key, held) in &self.held {
            match held {
                Held::Set { saved: false } => {
                    if let Some(json) = stringify(&env, values.get_named_property(key)?)? {
                        rows.push((key.clone(), json));
                    }
                }
                Held::Loaded {
                    used_at,
                    used: true,
                } if now - used_at >= USED_AT_PRECISION_SECS => used_keys.push(key.clone()),
                _ => {}
            }
        }
        if rows.is_empty() && used_keys.is_empty() {
            return Ok(());
        }
        if let Err(e) = self.save(&rows, &used_keys, now) {
            debug!("could not save the plugin cache {}: {e:?}", self.name);
            return Ok(());
        }
        for held in self.held.values_mut() {
            match held {
                Held::Set { saved } => *saved = true,
                Held::Loaded { used_at, used } if *used => *used_at = now,
                Held::Loaded { .. } => {}
            }
        }
        Ok(())
    }

    /// Whether the cache holds `key`, loading it when it is stored.
    fn find(&mut self, env: &Env, key: &str) -> napi::Result<bool> {
        if matches!(self.held.get(key), Some(Held::Set { .. })) {
            return Ok(true);
        }
        if reads_are_off(env)? {
            return Ok(false);
        }
        if !self.held.contains_key(key) {
            let row = self.store().map(|store| store.row(key)).transpose();
            let row = match row {
                Ok(row) => row.flatten(),
                Err(e) => {
                    debug!("could not read the plugin cache {}: {e:?}", self.name);
                    None
                }
            };
            let Some(row) = row else {
                return Ok(false);
            };
            let Some(value) = parse(env, row.value)? else {
                return Ok(false);
            };
            self.values.get_value(env)?.set_named_property(key, value)?;
            self.held.insert(
                key.to_string(),
                Held::Loaded {
                    used_at: row.used_at,
                    used: false,
                },
            );
        }
        // An entry whose use goes unreported could stand in for reads Nx never sees.
        Ok(READ_LOG.append(&self.log_line("")).is_ok())
    }

    fn save(&mut self, rows: &[(String, String)], used: &[String], now: i64) -> anyhow::Result<()> {
        if !rows.is_empty() {
            READ_LOG.append(&self.log_line("!write "))?;
        }
        self.store()
            .context("the database could not be opened")?
            .save(rows, used, now)?;
        // Checking for the file would count as reading a cache Nx never recorded.
        if READ_LOG.path().is_none() {
            remove_old_json_cache(&self.directory.join(&self.name));
        }
        Ok(())
    }

    fn store(&mut self) -> Option<&Store> {
        let (directory, name) = (&self.directory, &self.name);
        self.store
            .get_or_insert_with(|| {
                Store::open(directory, name)
                    .inspect_err(|e| debug!("could not open the plugin cache {name}: {e:?}"))
                    .ok()
            })
            .as_ref()
    }

    fn log_line(&self, kind: &str) -> String {
        let path = self.directory.join(PLUGIN_CACHE_DB_NAME).join(&self.name);
        format!("{kind}{}\n", path.display())
    }
}

impl ObjectFinalize for PluginCache {
    fn finalize(self, env: Env) -> napi::Result<()> {
        self.values.unref(&env)
    }
}

/// Changes with every save to the cache that `cachePath` names. `null` when it
/// was never saved.
#[napi]
pub fn plugin_cache_stamp(cache_path: String) -> anyhow::Result<Option<String>> {
    let path = Path::new(&cache_path);
    let (Some(directory), Some(name)) = (path.parent(), path.file_name()) else {
        return Ok(None);
    };
    let file = db_path(directory, PLUGIN_CACHE_DB_NAME);
    if !file.try_exists()? {
        return Ok(None);
    }
    // A connection kept open would go on reading a database that was deleted.
    let conn = Connection::open_with_flags(&file, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    conn.busy_timeout(BUSY_TIMEOUT)?;
    Ok(stamp(&conn, &name.to_string_lossy())?)
}

fn stamp(conn: &Connection, cache: &str) -> rusqlite::Result<Option<String>> {
    conn.query_row(
        "SELECT stamp FROM plugin_cache_stamps WHERE cache = ?1",
        params![cache],
        |row| row.get(0),
    )
    .optional()
}

/// `process.env` rather than this process's environment: worker threads and
/// WASM only see changes to the former.
fn reads_are_off(env: &Env) -> napi::Result<bool> {
    let process: Object = env.get_global()?.get_named_property("process")?;
    let vars: Object = process.get_named_property("env")?;
    let value: Option<String> = vars.get("NX_CACHE_PROJECT_GRAPH")?;
    Ok(value.as_deref() == Some("false"))
}

/// `None` for what JSON cannot hold, such as a circular value.
fn stringify(env: &Env, value: Unknown) -> napi::Result<Option<String>> {
    let json: Object = env.get_global()?.get_named_property("JSON")?;
    let stringify: Function<Unknown, Either<String, Undefined>> =
        json.get_named_property("stringify")?;
    Ok(match stringify.call(value) {
        Ok(Either::A(json)) => Some(json),
        Ok(Either::B(())) => None,
        Err(e) => {
            debug!("could not serialize a plugin cache entry: {e:?}");
            None
        }
    })
}

fn parse<'env>(env: &'env Env, value: String) -> napi::Result<Option<Unknown<'env>>> {
    let json: Object = env.get_global()?.get_named_property("JSON")?;
    let parse: Function<String, Unknown> = json.get_named_property("parse")?;
    Ok(parse
        .call(value)
        .inspect_err(|e| debug!("could not parse a plugin cache entry: {e:?}"))
        .ok())
}

/// Nx versions before the database kept each cache in a JSON file. Another
/// branch may still use one, so it goes once it is as old as an unused entry.
fn remove_old_json_cache(path: &Path) {
    let is_old = std::fs::metadata(path)
        .and_then(|metadata| metadata.modified())
        .is_ok_and(|modified| {
            modified
                .elapsed()
                .is_ok_and(|age| age.as_secs() as i64 >= MAX_UNUSED_SECS)
        });
    if is_old {
        std::fs::remove_file(path).ok();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn db() -> Arc<Mutex<NxDbConnection>> {
        Arc::new(Mutex::new(NxDbConnection::new(
            Connection::open_in_memory().unwrap(),
        )))
    }

    fn rows(keys: &[&str]) -> Vec<(String, String)> {
        keys.iter()
            .map(|key| (key.to_string(), format!("\"{key}\"")))
            .collect()
    }

    fn stamp_of(store: &Store) -> Option<String> {
        store
            .with_connection(|conn| stamp(conn, &store.cache))
            .unwrap()
    }

    fn value(store: &Store, key: &str) -> Option<String> {
        store.row(key).unwrap().map(|row| row.value)
    }

    #[test]
    fn keeps_caches_with_the_same_key_apart() {
        let db = db();
        let a = Store::new(db.clone(), "a").unwrap();
        let b = Store::new(db, "b").unwrap();
        a.save(&[("key".into(), "1".into())], &[], 0).unwrap();
        b.save(&[("key".into(), "2".into())], &[], 0).unwrap();

        assert_eq!(value(&a, "key").as_deref(), Some("1"));
        assert_eq!(value(&b, "key").as_deref(), Some("2"));
    }

    #[test]
    fn changes_only_the_saved_caches_stamp() {
        let db = db();
        let a = Store::new(db.clone(), "a").unwrap();
        let b = Store::new(db, "b").unwrap();
        assert_eq!(stamp_of(&a), None);

        a.save(&rows(&["one"]), &[], 0).unwrap();
        let first = stamp_of(&a);
        assert!(first.is_some());
        b.save(&rows(&["one"]), &[], 0).unwrap();
        assert_eq!(stamp_of(&a), first);

        a.save(&rows(&["one"]), &[], 0).unwrap();
        assert_ne!(stamp_of(&a), first);
    }

    #[test]
    fn noting_a_use_keeps_the_stamp() {
        let store = Store::new(db(), "a").unwrap();
        store.save(&rows(&["one"]), &[], 0).unwrap();
        let before = stamp_of(&store);
        store.save(&[], &["one".into()], 100).unwrap();

        assert_eq!(stamp_of(&store), before);
        assert_eq!(store.row("one").unwrap().unwrap().used_at, 100);
    }

    #[test]
    fn deletes_rows_of_any_cache_that_went_unused_for_a_week() {
        let db = db();
        let a = Store::new(db.clone(), "a").unwrap();
        let b = Store::new(db, "b").unwrap();
        a.save(&rows(&["unused", "used"]), &[], 0).unwrap();
        a.save(&[], &["used".into()], MAX_UNUSED_SECS).unwrap();
        assert!(value(&a, "unused").is_some());

        b.save(&rows(&["new"]), &[], MAX_UNUSED_SECS + 1).unwrap();
        assert_eq!(value(&a, "unused"), None);
        assert!(value(&a, "used").is_some());
    }

    #[test]
    fn processes_saving_at_once_keep_each_others_rows() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("cache.db");
        let handles: Vec<_> = (0..4)
            .map(|i| {
                let path = path.clone();
                std::thread::spawn(move || {
                    let conn = NxDbConnection::new(Connection::open(path).unwrap());
                    conn.conn
                        .as_ref()
                        .unwrap()
                        .busy_timeout(BUSY_TIMEOUT)
                        .unwrap();
                    let store = Store::new(Arc::new(Mutex::new(conn)), "a").unwrap();
                    for j in 0..10 {
                        store.save(&rows(&[&format!("{i}-{j}")]), &[], 0).unwrap();
                    }
                })
            })
            .collect();
        for handle in handles {
            handle.join().unwrap();
        }

        let conn = NxDbConnection::new(Connection::open(path).unwrap());
        let store = Store::new(Arc::new(Mutex::new(conn)), "a").unwrap();
        for i in 0..4 {
            for j in 0..10 {
                assert!(value(&store, &format!("{i}-{j}")).is_some());
            }
        }
    }

    #[test]
    fn removes_only_an_old_json_cache() {
        let dir = tempfile::tempdir().unwrap();
        let (old, recent) = (dir.path().join("old.hash"), dir.path().join("recent.hash"));
        let file = File::create(&old).unwrap();
        file.set_modified(SystemTime::now() - Duration::from_secs(MAX_UNUSED_SECS as u64 + 60))
            .unwrap();
        File::create(&recent).unwrap();

        remove_old_json_cache(&old);
        remove_old_json_cache(&recent);
        assert!(!old.exists());
        assert!(recent.exists());
    }
}
