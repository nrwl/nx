use crate::native::db::connection::NxDbConnection;
use napi::bindgen_prelude::External;
use rusqlite::params;
use std::sync::{Arc, Mutex};

/// Repo keys that took git subprocesses to derive, with the git state they
/// were derived from.
pub const SCHEMA: &str = "CREATE TABLE IF NOT EXISTS repo_keys (
    workspace_root TEXT PRIMARY KEY NOT NULL,
    fingerprint TEXT NOT NULL,
    repo_key TEXT
);";

/// A stored key, which is `null` for a workspace with no identity.
#[napi(object)]
pub struct StoredRepoKey {
    pub repo_key: Option<String>,
}

#[napi]
pub struct RepoKeys {
    db: Arc<Mutex<NxDbConnection>>,
}

#[napi]
impl RepoKeys {
    #[napi(constructor)]
    pub fn new(
        #[napi(ts_arg_type = "ExternalObject<NxDbConnection>")] db: &External<
            Arc<Mutex<NxDbConnection>>,
        >,
    ) -> anyhow::Result<Self> {
        db.lock().unwrap().execute_batch(SCHEMA)?;
        Ok(Self { db: Arc::clone(db) })
    }

    /// The key stored for `workspace_root`, if it was derived from the same
    /// `fingerprint`.
    #[napi]
    pub fn get(
        &self,
        workspace_root: String,
        fingerprint: String,
    ) -> anyhow::Result<Option<StoredRepoKey>> {
        self.db.lock().unwrap().query_row(
            "SELECT repo_key FROM repo_keys WHERE workspace_root = ?1 AND fingerprint = ?2",
            params![workspace_root, fingerprint],
            |row| {
                Ok(StoredRepoKey {
                    repo_key: row.get(0)?,
                })
            },
        )
    }

    #[napi]
    pub fn record(
        &self,
        workspace_root: String,
        fingerprint: String,
        repo_key: Option<String>,
    ) -> anyhow::Result<()> {
        self.db.lock().unwrap().execute(
            "INSERT INTO repo_keys (workspace_root, fingerprint, repo_key) VALUES (?1, ?2, ?3)
             ON CONFLICT(workspace_root) DO UPDATE SET fingerprint = excluded.fingerprint, repo_key = excluded.repo_key",
            params![workspace_root, fingerprint, repo_key],
        )?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;

    fn repo_keys() -> RepoKeys {
        let db = External::new(Arc::new(Mutex::new(NxDbConnection::new(
            Connection::open_in_memory().unwrap(),
        ))));
        RepoKeys::new(&db).unwrap()
    }

    #[test]
    fn answers_only_for_the_same_fingerprint() {
        let keys = repo_keys();
        keys.record("/ws".into(), "a".into(), Some("key".into()))
            .unwrap();
        assert_eq!(
            keys.get("/ws".into(), "a".into())
                .unwrap()
                .and_then(|stored| stored.repo_key),
            Some("key".into())
        );
        assert!(keys.get("/ws".into(), "b".into()).unwrap().is_none());
        assert!(keys.get("/other".into(), "a".into()).unwrap().is_none());
    }

    #[test]
    fn stores_a_missing_key_and_replaces_it() {
        let keys = repo_keys();
        keys.record("/ws".into(), "a".into(), None).unwrap();
        let stored = keys.get("/ws".into(), "a".into()).unwrap().unwrap();
        assert_eq!(stored.repo_key, None);

        keys.record("/ws".into(), "b".into(), Some("key".into()))
            .unwrap();
        assert!(keys.get("/ws".into(), "a".into()).unwrap().is_none());
    }
}
