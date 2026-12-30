use std::sync::{Arc, Mutex};

use napi::bindgen_prelude::External;
use nx_core::db::connection::NxDbConnection;
use nx_core::db::plugin_cache as core;

/// What decides whether an entry is worth checking against the disk.
#[napi(object)]
pub struct PluginCacheCandidate {
    pub id: String,
    pub key: String,
    pub header: String,
}

impl From<core::PluginCacheCandidate> for PluginCacheCandidate {
    fn from(candidate: core::PluginCacheCandidate) -> Self {
        Self {
            id: candidate.id,
            key: candidate.key,
            header: candidate.header,
        }
    }
}

#[napi(object)]
pub struct PluginCacheRecord {
    pub record: String,
    /// The stats `workspace_root` saw, or `null` when it never used the entry.
    pub stats: Option<String>,
}

impl From<core::PluginCacheRecord> for PluginCacheRecord {
    fn from(record: core::PluginCacheRecord) -> Self {
        Self {
            record: record.record,
            stats: record.stats,
        }
    }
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

impl From<core::PluginCacheBaseline> for PluginCacheBaseline {
    fn from(baseline: core::PluginCacheBaseline) -> Self {
        Self {
            id: baseline.id,
            key: baseline.key,
            header: baseline.header,
            record: baseline.record,
            stats: baseline.stats,
            plugin_caches: baseline.plugin_caches,
        }
    }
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

impl From<NewPluginCacheEntry> for core::NewPluginCacheEntry {
    fn from(entry: NewPluginCacheEntry) -> Self {
        Self {
            id: entry.id,
            slot: entry.slot,
            key: entry.key,
            only_root: entry.only_root,
            header: entry.header,
            record: entry.record,
            result: entry.result,
            workspace_root: entry.workspace_root,
            stats: entry.stats,
            plugin_caches: entry.plugin_caches,
        }
    }
}

#[napi]
pub struct PluginCache {
    inner: core::PluginCache,
}

#[napi]
impl PluginCache {
    #[napi(constructor)]
    pub fn new(
        #[napi(ts_arg_type = "ExternalObject<NxDbConnection>")] db: &External<
            Arc<Mutex<NxDbConnection>>,
        >,
    ) -> anyhow::Result<Self> {
        Ok(Self {
            inner: core::PluginCache::new(db)?,
        })
    }

    /// The slot's entries `workspace_root` may use: those it has used first,
    /// then the most recently used.
    #[napi]
    pub fn candidates(
        &self,
        slot: String,
        workspace_root: String,
    ) -> anyhow::Result<Vec<PluginCacheCandidate>> {
        let candidates = self.inner.candidates(slot, workspace_root)?;
        Ok(candidates.into_iter().map(Into::into).collect())
    }

    #[napi]
    pub fn record(
        &self,
        id: String,
        workspace_root: String,
    ) -> anyhow::Result<Option<PluginCacheRecord>> {
        Ok(self.inner.record(id, workspace_root)?.map(Into::into))
    }

    #[napi]
    pub fn result(&self, id: String) -> anyhow::Result<Option<String>> {
        self.inner.result(id)
    }

    /// Notes that `workspace_root` used the entry, with the stats it took on.
    #[napi]
    pub fn mark_used(
        &self,
        id: String,
        workspace_root: String,
        stats: Option<String>,
    ) -> anyhow::Result<()> {
        self.inner.mark_used(id, workspace_root, stats)
    }

    #[napi]
    pub fn baseline(
        &self,
        slot: String,
        workspace_root: String,
    ) -> anyhow::Result<Option<PluginCacheBaseline>> {
        Ok(self.inner.baseline(slot, workspace_root)?.map(Into::into))
    }

    /// Stores an entry and makes it the checkout's baseline.
    #[napi]
    pub fn store(&self, entry: NewPluginCacheEntry) -> anyhow::Result<()> {
        self.inner.store(entry.into())
    }

    /// Drops the checkout's baseline. The slot's entries still hold.
    #[napi]
    pub fn forget_baseline(&self, slot: String, workspace_root: String) -> anyhow::Result<()> {
        self.inner.forget_baseline(slot, workspace_root)
    }
}
