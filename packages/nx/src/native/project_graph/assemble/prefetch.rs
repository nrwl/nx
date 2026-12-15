//! A plugin's createNodes, started as soon as its worker loaded rather than
//! once every plugin has: the graph build that follows takes the call's
//! results in place of making it. The call opens the plugin's graph session,
//! as a build's own createNodes would, so a prefetch the build does not take
//! must be released.

use futures::FutureExt;
use futures::future::BoxFuture;
use std::sync::{Arc, Mutex};
use tokio::sync::oneshot;

use super::PluginFailure;
use super::napi::failure;
use crate::native::ipc::js::Js;
use crate::native::models::nx_json::NxJsonConfiguration;
use crate::native::models::plugins::CreateNodesContext;
use crate::native::plugins::isolation::host::PluginHost;
use crate::native::plugins::isolation::lifecycle::{PluginHook, PluginPhase};
use crate::native::plugins::isolation::napi::NativePluginWorkerHost;
use crate::native::project_graph::configuration::create_nodes::{
    NodesPlugin, PluginCreateNodesResults,
};

pub(crate) type Call =
    oneshot::Receiver<std::result::Result<PluginCreateNodesResults, PluginFailure>>;

#[napi]
pub struct NativeCreateNodesPrefetch {
    host: PluginHost,
    call: Arc<Mutex<Option<Call>>>,
}

#[napi]
impl NativeCreateNodesPrefetch {
    #[napi(factory)]
    pub fn start(
        host: &NativePluginWorkerHost,
        config_files: Vec<String>,
        #[napi(ts_arg_type = "import('../config/nx-json').NxJsonConfiguration")] nx_json: Js<
            NxJsonConfiguration,
        >,
        workspace_root: String,
    ) -> Self {
        let host = host.plugin_host();
        let context = CreateNodesContext {
            nx_json_configuration: nx_json.0,
            workspace_root,
        };
        let caller = host.clone();
        let (sender, call) = oneshot::channel();
        napi::bindgen_prelude::spawn(async move {
            let result = caller
                .create_nodes(config_files, context, false)
                .await
                .map(Option::unwrap_or_default)
                .map_err(failure);
            let _ = sender.send(result);
        });
        Self {
            host,
            call: Arc::new(Mutex::new(Some(call))),
        }
    }

    /// Closes the graph session the call opened, once the call settles.
    #[napi]
    pub fn release(&self) {
        let Some(call) = self.call.lock().unwrap().take() else {
            return;
        };
        let host = self.host.clone();
        napi::bindgen_prelude::spawn(async move {
            let _ = call.await;
            host.notify_phase_aborted(PluginPhase::Graph, PluginHook::CreateNodes);
        });
    }
}

impl NativeCreateNodesPrefetch {
    /// The prefetched call, for a plugin's createNodes in a graph build.
    pub fn nodes_plugin(&self, fallback: Arc<dyn NodesPlugin>) -> Arc<dyn NodesPlugin> {
        Arc::new(PrefetchedNodes {
            call: Arc::clone(&self.call),
            fallback,
        })
    }
}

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
