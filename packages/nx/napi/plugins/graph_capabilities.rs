use napi::bindgen_prelude::External;
use nx_core::db::connection::NxDbConnection;
use nx_core::plugins::graph_capabilities as core;
use std::sync::{Arc, Mutex};

#[napi(object)]
pub struct CachedPluginCapabilities {
    pub create_nodes_pattern: Option<String>,
    pub has_create_dependencies: bool,
    pub has_create_metadata: bool,
    pub has_pre_tasks_execution: bool,
    pub has_post_tasks_execution: bool,
}

impl From<CachedPluginCapabilities> for core::CachedPluginCapabilities {
    fn from(c: CachedPluginCapabilities) -> Self {
        Self {
            create_nodes_pattern: c.create_nodes_pattern,
            has_create_dependencies: c.has_create_dependencies,
            has_create_metadata: c.has_create_metadata,
            has_pre_tasks_execution: c.has_pre_tasks_execution,
            has_post_tasks_execution: c.has_post_tasks_execution,
        }
    }
}

impl From<core::CachedPluginCapabilities> for CachedPluginCapabilities {
    fn from(c: core::CachedPluginCapabilities) -> Self {
        Self {
            create_nodes_pattern: c.create_nodes_pattern,
            has_create_dependencies: c.has_create_dependencies,
            has_create_metadata: c.has_create_metadata,
            has_pre_tasks_execution: c.has_pre_tasks_execution,
            has_post_tasks_execution: c.has_post_tasks_execution,
        }
    }
}

#[napi]
pub struct NxPluginCapabilities {
    inner: core::NxPluginCapabilities,
}

#[napi]
impl NxPluginCapabilities {
    #[napi(constructor)]
    pub fn new(
        #[napi(ts_arg_type = "ExternalObject<NxDbConnection>")] db: &External<
            Arc<Mutex<NxDbConnection>>,
        >,
    ) -> anyhow::Result<Self> {
        Ok(Self {
            inner: core::NxPluginCapabilities::new(Arc::clone(db))?,
        })
    }

    #[napi]
    pub fn record(
        &self,
        computed_at: i64,
        capabilities: Vec<CachedPluginCapabilities>,
    ) -> anyhow::Result<()> {
        self.inner.record(
            computed_at,
            capabilities.into_iter().map(Into::into).collect(),
        )
    }

    /// The capabilities recorded with the graph computed at `computed_at`, or
    /// null when what is recorded belongs to another build or nothing is.
    #[napi]
    pub fn get(&self, computed_at: i64) -> anyhow::Result<Option<Vec<CachedPluginCapabilities>>> {
        Ok(self
            .inner
            .get(computed_at)?
            .map(|capabilities| capabilities.into_iter().map(Into::into).collect()))
    }
}
