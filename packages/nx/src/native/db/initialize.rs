use crate::native::db::connection::NxDbConnection;
use crate::native::tasks::details::SCHEMA as TASK_DETAILS_SCHEMA;
use crate::native::tasks::running_tasks_service::READINESS_SCHEMA as RUNNING_TASK_READINESS_SCHEMA;
use crate::native::tasks::running_tasks_service::SCHEMA as RUNNING_TASKS_SCHEMA;
use crate::native::tasks::task_history::SCHEMA as TASK_HISTORY_SCHEMA;
use crate::native::tasks::task_invocation_tracker::SCHEMA as TASK_INVOCATIONS_SCHEMA;
use rusqlite::vtab::array;
use rusqlite::{Connection, OpenFlags};
#[cfg(not(target_arch = "wasm32"))]
use std::fs::File;
use std::fs::{remove_file, write};
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use tracing::{debug, trace};

/// Bump this ONLY when the database schema changes.
pub const DB_VERSION: &str = "8";

// Error reporting constants - static strings to avoid allocations in error paths
const REPORTING_INSTRUCTIONS_PERSISTENT: &str = "If the issue persists, please help us improve Nx by capturing logs and reporting this issue:\n\
      1. Run: NX_NATIVE_FILE_LOGGING=nx::native::db=trace nx <your-command>\n\
      2. Create an issue at https://github.com/nrwl/nx/issues/new/choose and include the .nx/workspace-data/nx.log file";

const REPORTING_INSTRUCTIONS_IMMEDIATE: &str = "Please help us improve Nx by capturing logs and reporting this issue:\n\
      1. Run: NX_NATIVE_FILE_LOGGING=nx::native::db=trace nx <your-command>\n\
      2. Create an issue at https://github.com/nrwl/nx/issues/new/choose and include the .nx/workspace-data/nx.log file";

/// Returns reporting instructions for error messages.
///
/// # Parameters
/// * `is_known_error` - When `true`, returns instructions with "If the issue persists" prefix
///   for errors with user-actionable guidance. When `false`, returns immediate reporting
///   instructions for unexpected errors.
fn reporting_instructions(is_known_error: bool) -> &'static str {
    if is_known_error {
        REPORTING_INSTRUCTIONS_PERSISTENT
    } else {
        REPORTING_INSTRUCTIONS_IMMEDIATE
    }
}

/// Returns appropriate reset instruction based on whether error has user-actionable guidance.
///
/// # Parameters
/// * `is_known_error` - When `true`, returns "Then try" for errors with guidance already provided.
///   When `false`, returns more explicit instruction for unexpected errors.
fn reset_instruction(is_known_error: bool) -> &'static str {
    if is_known_error {
        "Then try: nx reset"
    } else {
        "To try to fix this, run: nx reset"
    }
}

/// Creates a user-friendly error message for filesystem IO errors with specific guidance based on error type
fn create_io_error(operation: &str, path: &Path, error: std::io::Error) -> anyhow::Error {
    let specific_guidance = match error.kind() {
        ErrorKind::PermissionDenied => {
            format!(
                "Try:\n\
                - Verify you have read and write permissions for: {}\n\
                - Check that you own the file/directory or your user has access\n\
                - Ensure the filesystem is not mounted read-only\n\
                - If using Docker, ensure volume has correct permissions\n\
                - If running in a restricted environment, you may need administrator privileges",
                path.display()
            )
        }
        ErrorKind::StorageFull => "Try:\n\
            - Free up disk space on the drive containing the workspace\n\
            - Move the workspace to a drive with more available space\n\
            - Check for large files that can be removed"
            .to_string(),
        ErrorKind::AlreadyExists => {
            "This may indicate a previous Nx process did not clean up properly.\n\
            \n\
            Try:\n\
            - Ensure no other Nx processes are running\n\
            - Run nx reset to clean up stale files"
                .to_string()
        }
        _ => {
            return anyhow::anyhow!(
                "An unexpected error occurred while initializing the workspace data:\n\
                \n\
                {}\n\
                \n\
                {}\n\
                \n\
                {}",
                error,
                reporting_instructions(false),
                reset_instruction(false)
            );
        }
    };

    anyhow::anyhow!(
        "Unable to initialize workspace data while attempting to {}:\n\
        \n\
        {}\n\
        \n\
        {}\n\
        \n\
        {}\n\
        \n\
        {}",
        operation,
        error,
        specific_guidance,
        reporting_instructions(true),
        reset_instruction(true)
    )
}

/// Creates a user-friendly error message for database errors
fn create_db_error(operation: &str, error: anyhow::Error) -> anyhow::Error {
    anyhow::anyhow!(
        "An unexpected error occurred while attempting to {}:\n\
        \n\
        {}\n\
        \n\
        {}\n\
        \n\
        {}",
        operation,
        error,
        reporting_instructions(false),
        reset_instruction(false)
    )
}

#[cfg(not(target_arch = "wasm32"))]
pub(super) fn unlock_file(lock_file: &File) {
    fs4::fs_std::FileExt::unlock(lock_file).ok();
}

#[cfg(target_arch = "wasm32")]
thread_local! {
    static HOLDS_SETUP_LOCK: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// Whether this thread holds the setup lock, which it can't take twice.
#[cfg(target_arch = "wasm32")]
pub(super) fn holds_setup_lock() -> bool {
    HOLDS_SETUP_LOCK.get()
}

#[cfg(target_arch = "wasm32")]
pub(super) fn unlock_file(lock_dir: &Path) {
    HOLDS_SETUP_LOCK.set(false);
    std::fs::remove_dir(lock_dir).ok();
}

#[cfg(target_arch = "wasm32")]
pub(super) fn create_lock_file(db_path: &Path) -> anyhow::Result<PathBuf> {
    let lock_dir = db_path.with_extension("lock.d");
    create_lock_dir(&lock_dir)?;
    HOLDS_SETUP_LOCK.set(true);
    Ok(lock_dir)
}

/// WASI has no flock; `mkdir` is atomic, but a killed holder leaves the
/// directory behind, so one older than any setup could take is taken over.
#[cfg(any(target_arch = "wasm32", all(test, unix)))]
fn create_lock_dir(lock_dir: &Path) -> anyhow::Result<()> {
    const STALE_AFTER: std::time::Duration = std::time::Duration::from_secs(30);
    loop {
        match std::fs::create_dir(lock_dir) {
            Ok(()) => return Ok(()),
            Err(e) if e.kind() == ErrorKind::AlreadyExists => {
                let taken_before = std::time::SystemTime::now() - STALE_AFTER;
                let removed = super::wasm_lock::remove_stale_lock_dir(lock_dir, taken_before)
                    .map_err(|e| create_io_error("remove a stale lock directory", lock_dir, e))?;
                if !removed {
                    std::thread::sleep(std::time::Duration::from_millis(25));
                }
            }
            Err(e) => return Err(create_io_error("create lock directory", lock_dir, e)),
        }
    }
}

#[cfg(not(target_arch = "wasm32"))]
pub(super) fn create_lock_file(db_path: &Path) -> anyhow::Result<File> {
    let lock_file_path = db_path.with_extension("lock");
    trace!("Creating lock file at {:?}", lock_file_path);
    let lock_file = File::create(&lock_file_path)
        .map_err(|e| create_io_error("create lock file", &lock_file_path, e))?;

    trace!("Getting lock on db lock file");
    fs4::fs_std::FileExt::lock_exclusive(&lock_file)
        .inspect(|_| trace!("Got lock on db lock file"))
        .map_err(|e| create_io_error("acquire exclusive lock", &lock_file_path, e))?;
    Ok(lock_file)
}

pub(crate) fn initialize_db(db_path: &Path) -> anyhow::Result<NxDbConnection> {
    // Track if DB existed before we opened it for safety check on new DB creation
    let db_existed_before_open = db_path.exists();
    let mut database_recreated = false;

    loop {
        match open_database_connection(db_path) {
            Ok(mut c) => {
                let c = if db_existed_before_open {
                    trace!("Database already exists, reusing");
                    // The journal mode is stored in the file; the rest is per connection
                    if let Err(e) = configure_connection(&mut c) {
                        debug!("Could not configure the database connection: {:?}", e);
                    }
                    c
                } else {
                    // New DB — configure pragmas/journal mode and create tables
                    match configure_database(&mut c, db_path, database_recreated) {
                        Ok(_) => {
                            create_all_tables(&mut c)?;
                            c
                        }
                        Err(config_error) if !database_recreated => {
                            trace!("Failed to configure new database: {:?}", config_error);
                            c.close()?;
                            trace!("Removing new database files and retrying with fallback");
                            remove_all_database_files(db_path)?;
                            database_recreated = true;
                            continue;
                        }
                        Err(config_error) => return Err(config_error),
                    }
                };

                return Ok(c);
            }
            Err(reason) => {
                trace!(
                    "Unable to connect to existing database because: {:?}",
                    reason
                );
                trace!("Removing existing database and auxiliary files");
                remove_all_database_files(db_path)?;

                trace!("Initializing a new database");
                return initialize_db(db_path);
            }
        }
    }
}

fn create_all_tables(c: &mut NxDbConnection) -> anyhow::Result<()> {
    debug!("Creating all database tables");

    c.transaction(|conn| {
        // Order matters: tables with no FK dependencies first
        conn.execute_batch(TASK_DETAILS_SCHEMA)?;
        conn.execute_batch(RUNNING_TASKS_SCHEMA)?;
        conn.execute_batch(RUNNING_TASK_READINESS_SCHEMA)?;
        conn.execute_batch(TASK_INVOCATIONS_SCHEMA)?;

        // Metadata table (used by telemetry for session tracking)
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT)",
        )?;

        // Tables with FK dependencies
        conn.execute_batch(TASK_HISTORY_SCHEMA)?;
        // TODO: cache_outputs table is created by NxCache with conditional FK constraint

        Ok(())
    })?;

    Ok(())
}

fn open_database_connection(db_path: &Path) -> anyhow::Result<NxDbConnection> {
    trace!("Opening database connection to {:?}", db_path);
    let conn = Connection::open_with_flags(
        db_path,
        OpenFlags::SQLITE_OPEN_READ_WRITE
            | OpenFlags::SQLITE_OPEN_CREATE
            | OpenFlags::SQLITE_OPEN_URI
            | OpenFlags::SQLITE_OPEN_FULL_MUTEX,
    )
    .map_err(|e| create_db_error("open database", e.into()))?;

    // Load array module for rarray() functionality - needed per connection
    trace!("Loading SQLite array module");
    array::load_module(&conn)
        .map_err(|e| create_db_error("load SQLite array extension", e.into()))?;

    Ok(NxDbConnection::new(conn))
}

fn configure_database(
    connection: &mut NxDbConnection,
    db_path: &Path,
    allow_wal_fallback: bool,
) -> anyhow::Result<()> {
    // Try to set journal mode with automatic fallback
    let journal_mode = set_journal_mode(connection, db_path, allow_wal_fallback)?;
    trace!("Database configured with {} journal mode", journal_mode);
    configure_connection(connection)
}

fn configure_connection(connection: &mut NxDbConnection) -> anyhow::Result<()> {
    trace!("Configuring database pragmas");
    connection
        .pragma_update(None, "synchronous", "NORMAL")
        .map_err(|e| create_db_error("configure database synchronous mode", e.into()))?;

    connection
        .busy_handler(Some(|tries| tries <= 12))
        .map_err(|e| create_db_error("configure database busy handler", e.into()))?;

    Ok(())
}

fn set_journal_mode(
    connection: &NxDbConnection,
    db_path: &Path,
    allow_wal_fallback: bool,
) -> anyhow::Result<&'static str> {
    // Proactively skip WAL on known-incompatible environments
    if is_known_incompatible_environment() {
        debug!("Detected environment with known WAL incompatibilities");
        debug!("Using DELETE journal mode");
        connection
            .pragma_update(None, "journal_mode", "DELETE")
            .map_err(|e| {
                diagnose_filesystem_issue(
                    db_path,
                    e.into(),
                    "DELETE (required for this environment)",
                )
            })?;
        trace!("Successfully enabled DELETE journal mode");
        return Ok("DELETE");
    }

    // Try WAL mode (best performance)
    match connection.pragma_update(None, "journal_mode", "WAL") {
        Ok(_) => {
            trace!("Successfully enabled WAL journal mode");
            return Ok("WAL");
        }
        Err(wal_error) => {
            trace!("WAL mode failed: {:?}", wal_error);

            // If fallback is not allowed yet, WAL failure might be due to stale auxiliary files
            // Return error to trigger cleanup and retry
            if !allow_wal_fallback {
                trace!("WAL failed before cleanup");
                trace!("Will clean up database files and retry");
                return Err(anyhow::anyhow!(
                    "WAL mode failed - cleanup needed: {}",
                    wal_error
                ));
            }

            // After cleanup, WAL still not supported - fall back to DELETE mode
            debug!("WAL not supported on this system after cleanup");
        }
    }

    // Fallback to DELETE mode (universal compatibility)
    connection
        .pragma_update(None, "journal_mode", "DELETE")
        .map_err(|e| {
            diagnose_filesystem_issue(db_path, e.into(), "DELETE (fallback after WAL failed)")
        })?;

    trace!("Successfully enabled DELETE journal mode");
    Ok("DELETE")
}

fn is_known_incompatible_environment() -> bool {
    // WASI has no shared memory for WAL's index.
    if cfg!(target_arch = "wasm32") {
        return true;
    }
    #[cfg(target_os = "linux")]
    {
        if is_wsl1() {
            debug!("WSL1 detected - will use DELETE journal mode");
            return true;
        }
    }
    false
}

#[cfg(target_os = "linux")]
fn is_wsl1() -> bool {
    use std::sync::OnceLock;
    static IS_WSL1: OnceLock<bool> = OnceLock::new();

    *IS_WSL1.get_or_init(|| {
        // WSL1 has "Microsoft" in /proc/version but not "WSL2"
        std::fs::read_to_string("/proc/version")
            .map(|contents| contents.contains("Microsoft") && !contents.contains("WSL2"))
            .unwrap_or(false)
    })
}

/// Creates an auxiliary database file path by appending a suffix to the database path.
/// Uses OsString operations to avoid UTF-8 conversion and handle all valid paths correctly.
fn auxiliary_path(db_path: &Path, suffix: &str) -> PathBuf {
    let mut path = db_path.as_os_str().to_os_string();
    path.push(suffix);
    PathBuf::from(path)
}

fn remove_all_database_files(db_path: &Path) -> anyhow::Result<()> {
    // Build list of all database-related files to remove
    let files_to_remove = [
        (db_path.to_path_buf(), "database file"),
        (auxiliary_path(db_path, "-wal"), "WAL file"),
        (auxiliary_path(db_path, "-shm"), "shared memory file"),
    ];

    // Remove all files with consistent error handling
    for (path, description) in files_to_remove {
        if path.exists() {
            match remove_file(&path) {
                Ok(_) => trace!("Removed {}: {:?}", description, path),
                Err(e) => trace!("Warning: failed to remove {}: {}", description, e),
            }
        }
    }

    Ok(())
}

/// Diagnose specific filesystem issues when setting journal mode fails
fn diagnose_filesystem_issue(
    db_path: &Path,
    original_error: anyhow::Error,
    context: &str,
) -> anyhow::Error {
    // Try to get the parent directory from the database path
    if let Some(parent_dir) = db_path.parent() {
        // Check if directory is writable by attempting to create a test file
        let test_file = parent_dir.join(".nx-write-test");
        match write(&test_file, b"test") {
            Ok(_) => {
                // Successfully wrote, clean up test file
                remove_file(&test_file).ok();

                // Directory is writable, so the issue is something else
                return anyhow::anyhow!(
                    "Unable to configure workspace database:\n\
                    \n\
                    Failed to set {} journal mode.\n\
                    \n\
                    {}\n\
                    \n\
                    The directory at {} exists and is writable, but SQLite cannot set the journal mode.\n\
                    This typically indicates:\n\
                    - The filesystem doesn't support SQLite's locking requirements (e.g., NFS, network drive)\n\
                    - The filesystem lacks support for required features\n\
                    - There are conflicting locks from another process\n\
                    \n\
                    Try:\n\
                    - Move your workspace to a local filesystem\n\
                    - Check for other processes accessing the cache directory\n\
                    \n\
                    {}\n\
                    \n\
                    {}",
                    context,
                    original_error,
                    parent_dir.display(),
                    reporting_instructions(true),
                    reset_instruction(true)
                );
            }
            Err(write_error) => {
                // Directory exists but is not writable
                return anyhow::anyhow!(
                    "Unable to configure workspace database:\n\
                    \n\
                    Failed to set {} journal mode.\n\
                    \n\
                    {}\n\
                    \n\
                    The directory at {} exists but has restricted permissions.\n\
                    SQLite successfully created the database file but cannot configure it due to filesystem restrictions.\n\
                    \n\
                    Try:\n\
                    - Verify you have read and write permissions for the cache directory\n\
                    - Check that you own the directory or your user has access\n\
                    - Ensure the filesystem is not mounted read-only\n\
                    - If using Docker, ensure volume has correct permissions\n\
                    - If running in a restricted environment, you may need administrator privileges\n\
                    \n\
                    {}\n\
                    \n\
                    {}\n\
                    \n\
                    Write error: {}",
                    context,
                    original_error,
                    parent_dir.display(),
                    reporting_instructions(true),
                    reset_instruction(true),
                    write_error
                );
            }
        }
    }

    // Fallback if we can't get the parent directory path
    anyhow::anyhow!(
        "Unable to configure workspace database:\n\
        \n\
        Failed to set {} journal mode.\n\
        \n\
        {}\n\
        \n\
        {}\n\
        \n\
        {}",
        context,
        original_error,
        reporting_instructions(false),
        reset_instruction(false)
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;
    use std::time::{Duration, SystemTime};

    #[cfg(unix)]
    fn create_lock_dir_in_background(lock_dir: &Path) -> mpsc::Receiver<()> {
        let (taken, receiver) = mpsc::channel();
        let lock_dir = lock_dir.to_path_buf();
        std::thread::spawn(move || {
            create_lock_dir(&lock_dir).unwrap();
            taken.send(()).ok();
        });
        receiver
    }

    #[cfg(unix)]
    #[test]
    fn waits_for_a_setup_lock_dir_that_is_held() {
        let dir = tempfile::tempdir().unwrap();
        let lock_dir = dir.path().join("test.lock.d");
        std::fs::create_dir(&lock_dir).unwrap();

        let taken = create_lock_dir_in_background(&lock_dir);
        assert!(taken.recv_timeout(Duration::from_millis(300)).is_err());
        std::fs::remove_dir(&lock_dir).unwrap();
        assert!(taken.recv_timeout(Duration::from_secs(5)).is_ok());
    }

    #[cfg(unix)]
    #[test]
    fn takes_over_a_setup_lock_dir_older_than_any_setup() {
        let dir = tempfile::tempdir().unwrap();
        let lock_dir = dir.path().join("test.lock.d");
        std::fs::create_dir(&lock_dir).unwrap();
        File::open(&lock_dir)
            .unwrap()
            .set_modified(SystemTime::now() - Duration::from_secs(31))
            .unwrap();

        let taken = create_lock_dir_in_background(&lock_dir);
        assert!(taken.recv_timeout(Duration::from_secs(5)).is_ok());
        assert!(lock_dir.exists());
    }

    fn has_table(conn: &NxDbConnection, table_name: &str) -> bool {
        conn.query_row(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1",
            [table_name],
            |_| Ok(true),
        )
        .unwrap()
        .unwrap_or(false)
    }

    #[test]
    fn initialize_db_creates_new_db() -> anyhow::Result<()> {
        let temp_dir = tempfile::tempdir()?;
        let db_path = temp_dir.path().join("test.db");

        let conn = initialize_db(&db_path)?;

        assert!(has_table(&conn, "task_details"));
        assert!(has_table(&conn, "metadata"));

        Ok(())
    }

    #[test]
    fn initialize_db_reuses_compatible_db() -> anyhow::Result<()> {
        let temp_dir = tempfile::tempdir()?;
        let db_path = temp_dir.path().join("test.db");

        // Create initial db
        let _ = initialize_db(&db_path)?;

        // Try to initialize again — should reuse existing db
        let conn = initialize_db(&db_path)?;

        assert!(has_table(&conn, "task_details"));
        Ok(())
    }

    #[test]
    fn initialize_db_configures_a_reused_db_connection() -> anyhow::Result<()> {
        let temp_dir = tempfile::tempdir()?;
        let db_path = temp_dir.path().join("test.db");
        let _ = initialize_db(&db_path)?;

        let conn = initialize_db(&db_path)?;

        let synchronous: Option<i64> = conn.query_row("PRAGMA synchronous", [], |r| r.get(0))?;
        // NORMAL; the default, FULL, syncs the WAL on every commit
        assert_eq!(synchronous, Some(1));
        Ok(())
    }
}
