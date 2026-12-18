//! A plugin's createNodes, started as soon as its worker loaded rather than
//! once every plugin has: the graph build that follows takes the call's
//! results in place of making it.

use futures::FutureExt;
use futures::future::BoxFuture;
use std::sync::{Arc, Mutex};
use tokio::sync::oneshot;

use super::PluginFailure;
use super::hosted::failure;
use crate::plugins::isolation::client::IsolatedPluginClient;
use crate::plugins::isolation::lifecycle::{PluginHook, PluginPhase};
use crate::plugins::public_api::CreateNodesContext;
use crate::project_graph::configuration::create_nodes::{
    NodesPlugin, PluginCreateNodesResults, read_results,
};

pub type Call = oneshot::Receiver<std::result::Result<PluginCreateNodesResults, PluginFailure>>;

/// Starts `host`'s createNodes on `config_files`. Callers must be inside a
/// Tokio runtime.
pub fn start(
    host: &IsolatedPluginClient,
    config_files: Vec<String>,
    context: CreateNodesContext,
) -> Call {
    let host = host.clone();
    let (sender, call) = oneshot::channel();
    tokio::spawn(async move {
        let result = host
            .create_nodes(config_files, context, false)
            .await
            .map(Option::unwrap_or_default)
            .map_err(failure)
            .and_then(read_results);
        let _ = sender.send(result);
    });
    call
}

/// Closes the graph session a call opened, once the call settles. Callers
/// must be inside a Tokio runtime.
pub fn release(host: &IsolatedPluginClient, call: Call) {
    let host = host.clone();
    tokio::spawn(async move {
        let _ = call.await;
        host.notify_phase_aborted(PluginPhase::Graph, PluginHook::CreateNodes);
    });
}

/// Answers createNodes with the prefetched call, and calls the plugin again
/// only if that call was already taken.
pub struct PrefetchedNodes {
    call: Mutex<Option<Call>>,
    fallback: Arc<dyn NodesPlugin>,
}

impl PrefetchedNodes {
    pub fn new(call: Call, fallback: Arc<dyn NodesPlugin>) -> Self {
        Self {
            call: Mutex::new(Some(call)),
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
