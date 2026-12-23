use anyhow::Result;

use rusqlite::{
    Connection, Error, OptionalExtension, Params, Row, Statement, ToSql, TransactionBehavior,
};
use std::thread;
use std::time::Duration;
use tracing::trace;

#[derive(Default)]
pub struct NxDbConnection {
    pub conn: Option<Connection>,
}

const MAX_RETRIES: u32 = 20;
const RETRY_DELAY: u64 = 25;

/// macro for handling the db when its busy
/// This is a macro instead of a function because some database operations need to take a &mut Connection, while returning a reference
/// This causes some quite complex lifetime issues that are quite hard to solve
///
/// Using a macro inlines the retry operation where it was called, and the lifetime issues are avoided
macro_rules! retry_db_operation_when_busy {
    ($conn:expr, $operation:expr) => {{
        let connection = 'retry: {
            for i in 1..MAX_RETRIES {
                match $operation {
                    r @ Ok(_) => break 'retry r,
                    Err(Error::SqliteFailure(err, _))
                        if err.code == rusqlite::ErrorCode::DatabaseBusy =>
                    {
                        trace!("Database busy. Retrying {} of {}", i, MAX_RETRIES);
                        #[cfg(target_arch = "wasm32")]
                        if let Some(db_path) = $conn.path() {
                            super::wasm_lock::remove_stale_sqlite_lock_when_busy(
                                std::path::Path::new(db_path),
                            );
                        }
                        let sleep = Duration::from_millis(RETRY_DELAY * 2_u64.pow(i));
                        let max_sleep = Duration::from_secs(12);
                        if (sleep >= max_sleep) {
                            thread::sleep(max_sleep);
                        } else {
                            thread::sleep(sleep);
                        }
                    }
                    err => break 'retry err,
                };
            }
            break 'retry Err(Error::SqliteFailure(
                rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_BUSY),
                Some("Database busy. Retried maximum number of times.".to_string()),
            ));
        };

        connection
    }};
}

impl NxDbConnection {
    pub fn new(connection: Connection) -> Self {
        Self {
            conn: Some(connection),
        }
    }

    /// Whether the database's file was deleted or replaced since it was opened.
    /// Always `false` on Windows, where an open file cannot be deleted.
    pub fn has_moved(&self) -> bool {
        let Some(conn) = &self.conn else {
            return false;
        };
        let mut moved: std::ffi::c_int = 0;
        // SAFETY: the handle outlives the call, which writes one int to `moved`.
        unsafe {
            rusqlite::ffi::sqlite3_file_control(
                conn.handle(),
                std::ptr::null(),
                rusqlite::ffi::SQLITE_FCNTL_HAS_MOVED,
                (&raw mut moved).cast(),
            );
        }
        moved != 0
    }

    pub fn execute<P: Params + Clone>(&self, sql: &str, params: P) -> Result<usize> {
        if let Some(conn) = &self.conn {
            retry_db_operation_when_busy!(conn, conn.execute(sql, params.clone()))
                .map_err(|e| anyhow::anyhow!("DB execute error: \"{}\", {:?}", sql, e))
        } else {
            anyhow::bail!("No database connection available")
        }
    }

    pub fn execute_batch(&self, sql: &str) -> Result<()> {
        if let Some(conn) = &self.conn {
            retry_db_operation_when_busy!(conn, conn.execute_batch(sql))
                .map_err(|e| anyhow::anyhow!("DB execute batch error: \"{}\", {:?}", sql, e))
        } else {
            anyhow::bail!("No database connection available")
        }
    }

    pub fn prepare(&self, sql: &str) -> Result<Statement<'_>> {
        if let Some(conn) = &self.conn {
            retry_db_operation_when_busy!(conn, conn.prepare(sql))
                .map_err(|e| anyhow::anyhow!("DB prepare error: \"{}\", {:?}", sql, e))
        } else {
            anyhow::bail!("No database connection available")
        }
    }

    pub fn transaction<T>(
        &mut self,
        transaction_operation: impl Fn(&Connection) -> rusqlite::Result<T>,
    ) -> Result<T> {
        self.transaction_with_behavior(TransactionBehavior::Deferred, transaction_operation)
    }

    /// Like `transaction`, but takes SQLite's write lock at `BEGIN` rather than
    /// at the first write, so work the closure does before that write (a
    /// filesystem check, say) is already serialised against every other writer
    /// to the same database file.
    pub fn transaction_immediate<T>(
        &mut self,
        transaction_operation: impl Fn(&Connection) -> rusqlite::Result<T>,
    ) -> Result<T> {
        self.transaction_with_behavior(TransactionBehavior::Immediate, transaction_operation)
    }

    fn transaction_with_behavior<T>(
        &mut self,
        behavior: TransactionBehavior,
        transaction_operation: impl Fn(&Connection) -> rusqlite::Result<T>,
    ) -> Result<T> {
        if let Some(conn) = self.conn.as_mut() {
            retry_db_operation_when_busy!(
                conn,
                conn.transaction_with_behavior(behavior).and_then(|tx| {
                    let result = transaction_operation(&tx)?;
                    tx.commit()?;
                    Ok(result)
                })
            )
            .map_err(|e| anyhow::anyhow!("DB transaction error: {:?}", e))
        } else {
            anyhow::bail!("No database connection available")
        }
    }

    pub fn query_row<T, P, F>(&self, sql: &str, params: P, f: F) -> Result<Option<T>>
    where
        P: Params + Clone,
        F: FnOnce(&Row<'_>) -> rusqlite::Result<T> + Clone,
    {
        if let Some(conn) = &self.conn {
            retry_db_operation_when_busy!(
                conn,
                conn.query_row(sql, params.clone(), f.clone()).optional()
            )
            .map_err(|e| anyhow::anyhow!("DB query error: \"{}\", {:?}", sql, e))
        } else {
            anyhow::bail!("No database connection available")
        }
    }

    /// Run a query and collect every row, retrying the whole prepare+query
    /// when SQLite reports DatabaseBusy. Use this instead of calling
    /// `prepare` + `query_map` directly — those bypass the retry wrapper
    /// and will surface DatabaseBusy to callers when another process
    /// briefly holds the write lock.
    pub fn query_map<T, P, F>(&self, sql: &str, params: P, f: F) -> Result<Vec<T>>
    where
        P: Params + Clone,
        F: FnMut(&Row<'_>) -> rusqlite::Result<T> + Clone,
    {
        if let Some(conn) = &self.conn {
            retry_db_operation_when_busy!(conn, {
                let mut stmt = conn.prepare(sql)?;
                stmt.query_map(params.clone(), f.clone())?
                    .collect::<rusqlite::Result<Vec<T>>>()
            })
            .map_err(|e| anyhow::anyhow!("DB query_map error: \"{}\", {:?}", sql, e))
        } else {
            anyhow::bail!("No database connection available")
        }
    }

    pub fn close(self) -> Result<()> {
        trace!("Closing database connection");
        if let Some(conn) = self.conn {
            conn.close()
                .map_err(|(_, err)| anyhow::anyhow!("Unable to close connection: {:?}", err))
        } else {
            anyhow::bail!("No database connection available")
        }
    }

    pub fn pragma_update<V>(
        &self,
        schema_name: Option<&str>,
        pragma_name: &str,
        pragma_value: V,
    ) -> Result<()>
    where
        V: ToSql + Clone,
    {
        if let Some(conn) = &self.conn {
            retry_db_operation_when_busy!(
                conn,
                conn.pragma_update(schema_name, pragma_name, pragma_value.clone())
            )
            .map_err(|e| anyhow::anyhow!("DB pragma update error: {:?}", e))
        } else {
            anyhow::bail!("No database connection available")
        }
    }

    pub fn busy_handler(&mut self, callback: Option<fn(i32) -> bool>) -> Result<()> {
        if let Some(conn) = &mut self.conn {
            retry_db_operation_when_busy!(conn, conn.busy_handler(callback))
                .map_err(|e| anyhow::anyhow!("DB busy handler error: {:?}", e))
        } else {
            anyhow::bail!("No database connection available")
        }
    }
}
