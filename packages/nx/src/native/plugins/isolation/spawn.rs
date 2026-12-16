//! Builds a plugin client from what JS resolved about a plugin.

use std::collections::HashMap;
use std::time::Duration;

use super::client::{
    IsolatedPluginClient, IsolatedPluginClientHooks, IsolatedPluginClientOptions, MESSAGE_TIMEOUT,
    NO_TIMEOUT,
};
use super::launcher::{IsolatedPluginLauncher, SocketPathSource};
use super::messages::PluginWorkerLoadPayload;
use nx_ipc::framing::max_message_size;
use nx_ipc::relayed::Relayed;
use nx_project_graph::config::nx_json::PluginConfiguration;

// Long enough to bridge two hook calls of one command, such as resolving a
// local plugin and then building the graph.
const SHUTDOWN_GRACE: Duration = Duration::from_secs(1);

/// A plugin and how to start its worker, as JS resolves it.
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginSpec {
    pub plugin: Relayed<PluginConfiguration>,
    /// The resolved plugin name, until the worker reports its own.
    pub name: String,
    pub root: String,
    pub plugin_path: String,
    #[serde(rename = "shouldRegisterTSTranspiler")]
    pub should_register_ts_transpiler: bool,
    pub workspace_root: String,
    pub worker: WorkerSpec,
}

/// How to start a worker. The client puts each worker's socket path into
/// `args` at `socket_arg`.
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkerSpec {
    pub program: String,
    pub args: Vec<String>,
    pub socket_arg: usize,
    pub cwd: String,
    /// What the first worker inherits, until the client is given another.
    pub env: HashMap<String, String>,
}

/// The limits a client enforces, read from the environment on the JS thread.
#[derive(Clone, Copy, Debug)]
pub struct ClientLimits {
    no_timeouts: bool,
    max_message_size: Option<u64>,
}

impl ClientLimits {
    pub fn from_env() -> Self {
        Self {
            no_timeouts: std::env::var("NX_PLUGIN_NO_TIMEOUTS").is_ok_and(|v| v == "true"),
            max_message_size: max_message_size(),
        }
    }
}

/// A client for one plugin, whose workers listen where `sockets` says.
pub fn client_from_spec(
    spec: PluginSpec,
    hooks: IsolatedPluginClientHooks,
    limits: ClientLimits,
    sockets: SocketPathSource,
) -> IsolatedPluginClient {
    let launcher = IsolatedPluginLauncher::new(
        spec.worker.program,
        spec.worker.args,
        spec.worker.socket_arg,
        spec.worker.cwd.into(),
        sockets,
        spec.worker.env,
    );
    let options = IsolatedPluginClientOptions {
        load: PluginWorkerLoadPayload {
            name: spec.name,
            plugin: spec.plugin,
            root: spec.root,
            plugin_path: spec.plugin_path,
            should_register_ts_transpiler: spec.should_register_ts_transpiler,
        },
        workspace_root: spec.workspace_root,
        message_timeout: if limits.no_timeouts {
            NO_TIMEOUT
        } else {
            MESSAGE_TIMEOUT
        },
        max_message_size: limits.max_message_size,
        shutdown_grace: SHUTDOWN_GRACE,
        launcher,
    };
    IsolatedPluginClient::new(options, hooks)
}
