//! A plugin's createNodes, started as soon as its worker loaded rather than
//! once every plugin has: the graph build that follows takes the call's
//! results in place of making it.

use futures::FutureExt;
use futures::future::BoxFuture;
use std::sync::{Arc, Mutex};
use tokio::sync::oneshot;

use super::PluginFailure;
use crate::native::project_graph::configuration::create_nodes::{
    NodesPlugin, PluginCreateNodesResults,
};

pub(crate) type Call =
    oneshot::Receiver<std::result::Result<PluginCreateNodesResults, PluginFailure>>;

/// Answers createNodes with the prefetched call, and calls the plugin again
/// only if that call was already taken.
pub(crate) struct PrefetchedNodes {
    call: Arc<Mutex<Option<Call>>>,
    fallback: Arc<dyn NodesPlugin>,
}

impl PrefetchedNodes {
    pub(crate) fn new(call: Call, fallback: Arc<dyn NodesPlugin>) -> Self {
        Self {
            call: Arc::new(Mutex::new(Some(call))),
            fallback,
        }
    }
}

impl NodesPlugin for PrefetchedNodes {
    fn name(&self) -> &str {
        self.fallback.name()
    }

    fn index(&self) -> Option<u32> {
        self.fallback.index()
    }

    fn create_nodes(
        &self,
        config_files: Vec<String>,
    ) -> BoxFuture<'static, std::result::Result<PluginCreateNodesResults, PluginFailure>> {
        let Some(call) = self.call.lock().unwrap().take() else {
            return self.fallback.create_nodes(config_files);
        };
        async move {
            call.await.unwrap_or_else(|_| {
                Err(PluginFailure::Message(
                    "The prefetched createNodes call did not finish".into(),
                ))
            })
        }
        .boxed()
    }
}
