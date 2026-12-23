pub mod connection;
pub(crate) mod initialize;
#[cfg(any(target_arch = "wasm32", all(test, unix)))]
mod lock_owner;
pub mod plugin_evaluation_cache;
pub mod repo_keys;
#[cfg(any(target_arch = "wasm32", all(test, unix)))]
mod wasm_lock;

use crate::native::machine_id::get_machine_id;
use crate::native::{db::connection::NxDbConnection, hasher::hash};
use napi::bindgen_prelude::External;
use std::collections::HashMap;
use std::fs::{create_dir_all, read_dir, remove_file};
use std::mem;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};
use tracing::{trace, trace_span};

type Connections = HashMap<(PathBuf, Option<String>), Arc<Mutex<NxDbConnection>>>;
static CONNECTIONS: LazyLock<Mutex<Connections>> = LazyLock::new(Default::default);

/// The process's one connection to a database, which JS and the native
/// orchestrator share
pub fn shared_db_connection(
    directory: PathBuf,
    db_name: Option<String>,
) -> anyhow::Result<Arc<Mutex<NxDbConnection>>> {
    let mut connections = CONNECTIONS.lock().unwrap_or_else(|e| e.into_inner());
    let key = (directory, db_name);
    if let Some(connection) = connections.get(&key) {
        return Ok(Arc::clone(connection));
    }
    let connection = open_nx_db(&key.0, key.1.clone())?;
    connections.insert(key, Arc::clone(&connection));
    Ok(connection)
}

/// Like `shared_db_connection`, but opens the database again once its file was
/// deleted or replaced
pub fn live_db_connection(
    directory: PathBuf,
    db_name: Option<String>,
) -> anyhow::Result<Arc<Mutex<NxDbConnection>>> {
    let connection = shared_db_connection(directory.clone(), db_name.clone())?;
    let has_moved = connection
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .has_moved();
    if !has_moved {
        return Ok(connection);
    }
    let key = (directory, db_name);
    let mut connections = CONNECTIONS.lock().unwrap_or_else(|e| e.into_inner());
    if connections
        .get(&key)
        .is_some_and(|current| Arc::ptr_eq(current, &connection))
    {
        connections.remove(&key);
    }
    drop(connections);
    shared_db_connection(key.0, key.1)
}

#[napi]
pub fn get_db_connection(
    directory: String,
    db_name: Option<String>,
) -> anyhow::Result<External<Arc<Mutex<NxDbConnection>>>> {
    Ok(External::new(shared_db_connection(
        directory.into(),
        db_name,
    )?))
}

/// Closes every connection `getDbConnection` opened; SQLite checkpoints the WAL
/// when the last connection to a file closes
#[napi]
pub fn close_db_connections() -> anyhow::Result<()> {
    let connections = mem::take(&mut *CONNECTIONS.lock().unwrap_or_else(|e| e.into_inner()));
    for connection in connections.into_values() {
        mem::take(&mut *connection.lock().unwrap_or_else(|e| e.into_inner())).close()?;
    }
    Ok(())
}

#[napi]
pub fn connect_to_nx_db(
    cache_dir: PathBuf,
    db_name: Option<String>,
) -> anyhow::Result<External<Arc<Mutex<NxDbConnection>>>> {
    Ok(External::new(open_nx_db(&cache_dir, db_name)?))
}

pub(crate) fn db_path(directory: &Path, db_name: &str) -> PathBuf {
    // WASI SQLite locks with dotfiles, which native SQLite's fcntl locks don't see.
    let binding = if cfg!(target_arch = "wasm32") {
        "-wasm"
    } else {
        ""
    };
    directory.join(format!("{db_name}{binding}-v{}.db", initialize::DB_VERSION))
}

fn open_nx_db(
    cache_dir: &Path,
    db_name: Option<String>,
) -> anyhow::Result<Arc<Mutex<NxDbConnection>>> {
    let mut db_file_name = db_name.unwrap_or_else(get_machine_id);

    if db_file_name.is_empty() {
        trace!("Invalid db file name, using fallback name");
        db_file_name = hash(b"machine");
    }

    let db_path = db_path(cache_dir, &db_file_name);
    create_dir_all(cache_dir)?;

    // rusqlite skips its check for single-threaded SQLite on wasm32.
    #[cfg(target_arch = "wasm32")]
    if unsafe { rusqlite::ffi::sqlite3_threadsafe() } == 0 {
        anyhow::bail!(
            "This WASM build of Nx has single-threaded SQLite. Build it with scripts/with-wasi-sdk.sh."
        );
    }
    #[cfg(target_arch = "wasm32")]
    anyhow::ensure!(
        lock_owner::register(true),
        "This WASM build of Nx has no SQLite unix-dotfile VFS to wrap."
    );

    trace_span!("process", id = crate::native::utils::process_id()).in_scope(|| {
        trace!("Creating connection to {:?}", db_path);
        let lock_file = initialize::create_lock_file(&db_path)?;

        #[cfg(target_arch = "wasm32")]
        wasm_lock::remove_stale_sqlite_lock(
            &db_path,
            lock_owner::holds_a_lock(),
            crate::native::utils::process_is_alive,
        );
        let c = initialize::initialize_db(&db_path)
            .inspect_err(|_| initialize::unlock_file(&lock_file))?;

        initialize::unlock_file(&lock_file);

        // Clean up DB files from older schema versions
        cleanup_stale_db_files(cache_dir, &db_file_name);

        Ok(Arc::new(Mutex::new(c)))
    })
}

/// Remove DB files belonging to old schema versions that haven't been
/// accessed in over 7 days. This avoids deleting a DB that another
/// Nx version (in a different worktree) is still actively using.
fn cleanup_stale_db_files(cache_dir: &Path, db_name: &str) {
    use std::time::{Duration, SystemTime};

    const STALE_THRESHOLD: Duration = Duration::from_secs(7 * 24 * 60 * 60); // 7 days

    let current_suffix = format!("-v{}.db", initialize::DB_VERSION);

    let entries = match read_dir(cache_dir) {
        Ok(entries) => entries,
        Err(_) => return,
    };

    let now = SystemTime::now();

    for entry in entries.flatten() {
        let file_name = entry.file_name();
        let name = file_name.to_string_lossy();

        // Only look at files that start with our db_name
        if !name.starts_with(db_name) {
            continue;
        }

        // Skip the current version's files
        let after_name = &name[db_name.len()..];
        if after_name.starts_with(&current_suffix) {
            continue;
        }

        // Match stale patterns: "{db_name}.db*" or "{db_name}-v{other}.db*"
        let is_old_unversioned = after_name.starts_with(".db");
        let is_old_versioned = after_name.starts_with("-v") && after_name.contains(".db");

        if !is_old_unversioned && !is_old_versioned {
            continue;
        }

        // Only delete if the file hasn't been modified in over 7 days
        let is_stale = entry
            .metadata()
            .ok()
            .and_then(|m| m.modified().ok())
            .and_then(|modified| now.duration_since(modified).ok())
            .is_some_and(|age| age > STALE_THRESHOLD);

        if is_stale {
            let path = entry.path();
            trace!("Removing stale DB file (>7 days old): {:?}", path);
            remove_file(&path).ok();
        }
    }
}

#[napi]
pub fn close_db_connection(
    #[napi(ts_arg_type = "ExternalObject<NxDbConnection>")] connection: &External<
        Arc<Mutex<NxDbConnection>>,
    >,
) -> anyhow::Result<()> {
    let conn = mem::take(&mut *connection.lock().unwrap());
    conn.close()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shares_one_connection_per_database() {
        let dir = tempfile::tempdir().unwrap();
        let open = |name: &str| shared_db_connection(dir.path().into(), Some(name.into())).unwrap();

        assert!(Arc::ptr_eq(&open("a"), &open("a")));
        assert!(!Arc::ptr_eq(&open("a"), &open("b")));
    }
}
