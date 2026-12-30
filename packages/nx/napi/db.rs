pub mod plugin_cache;

use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use napi::bindgen_prelude::External;

use nx_core::db;
use nx_core::db::connection::NxDbConnection;
use nx_core::db::repo_keys;

#[napi]
pub fn connect_to_nx_db(
    cache_dir: PathBuf,
    db_name: Option<String>,
) -> anyhow::Result<External<Arc<Mutex<NxDbConnection>>>> {
    Ok(External::new(db::connect_to_nx_db(cache_dir, db_name)?))
}

#[napi]
pub fn get_db_connection(
    directory: String,
    db_name: Option<String>,
) -> anyhow::Result<External<Arc<Mutex<NxDbConnection>>>> {
    Ok(External::new(db::shared_db_connection(
        directory.into(),
        db_name,
    )?))
}

/// Closes every connection `getDbConnection` opened; SQLite checkpoints the WAL
/// when the last connection to a file closes
#[napi]
pub fn close_db_connections() -> anyhow::Result<()> {
    db::close_db_connections()
}

#[napi]
pub fn close_db_connection(
    #[napi(ts_arg_type = "ExternalObject<NxDbConnection>")] connection: &External<
        Arc<Mutex<NxDbConnection>>,
    >,
) -> anyhow::Result<()> {
    db::close_db_connection(connection)
}

/// A stored key, which is `null` for a workspace with no identity.
#[napi(object)]
pub struct StoredRepoKey {
    pub repo_key: Option<String>,
}

impl From<repo_keys::StoredRepoKey> for StoredRepoKey {
    fn from(stored: repo_keys::StoredRepoKey) -> Self {
        Self {
            repo_key: stored.repo_key,
        }
    }
}

#[napi]
pub struct RepoKeys {
    inner: repo_keys::RepoKeys,
}

#[napi]
impl RepoKeys {
    #[napi(constructor)]
    pub fn new(
        #[napi(ts_arg_type = "ExternalObject<NxDbConnection>")] db: &External<
            Arc<Mutex<NxDbConnection>>,
        >,
    ) -> anyhow::Result<Self> {
        Ok(Self {
            inner: repo_keys::RepoKeys::new(db)?,
        })
    }

    /// The key stored for `workspace_root`, if it was derived from the same
    /// `fingerprint`.
    #[napi]
    pub fn get(
        &self,
        workspace_root: String,
        fingerprint: String,
    ) -> anyhow::Result<Option<StoredRepoKey>> {
        Ok(self.inner.get(workspace_root, fingerprint)?.map(Into::into))
    }

    #[napi]
    pub fn record(
        &self,
        workspace_root: String,
        fingerprint: String,
        repo_key: Option<String>,
    ) -> anyhow::Result<()> {
        self.inner.record(workspace_root, fingerprint, repo_key)
    }
}
