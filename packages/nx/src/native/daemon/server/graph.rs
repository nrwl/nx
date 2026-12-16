//! The project graph the daemon builds with the graph engine and keeps
//! current as files change. The JS host answers the parts of a build that need
//! Node: reading the graph's inputs, resolving plugins and reading executor
//! schemas, and the error a build with errors replies with.

use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Weak};

use futures::FutureExt;
use indexmap::IndexMap;
use serde::Serialize;

use crate::ipc::framing::Format;
use crate::ipc::serde_value::{from_value, to_value};
use crate::ipc::value::DaemonValue;
use crate::models::graph::ProjectGraph;
use crate::models::project::ProjectConfiguration;
use crate::plugins::isolation::host::{OutputStream, PluginHostHooks};
use crate::plugins::isolation::spawn::HostLimits;
use crate::project_graph::assemble::built::{
    BuiltGraph, ConfigurationErrorOutput, ErrorOutput, ExecutorLookup, NativeGraphInput,
};
use crate::project_graph::assemble::output::{GraphCachePaths, write_graph_cache};
use crate::project_graph::assemble::pipeline::ResolveExecutors;
use crate::project_graph::configuration::source_maps::ConfigurationSourceMaps;
use crate::project_graph::engine::graph::{GraphEngine, GraphStatus, ReadInputs};
use crate::project_graph::engine::registry::{
    PluginRegistry, PluginResolution, PluginSource, ResolvePlugins, ResolvedPlugin,
};

use super::host_protocol::{Frame, FrameKind};
use super::state::{ClientOut, State};
use super::{frame, log, reply};

/// The replies to a graph request for one revision, in both formats a client
/// may write.
#[derive(Clone)]
pub struct Served {
    pub revision: Option<u32>,
    message_pack: Arc<Vec<u8>>,
    json: Arc<Vec<u8>>,
}

impl Served {
    pub fn reply(&self, format: Format) -> Vec<u8> {
        match format {
            Format::MessagePack => self.message_pack.as_ref().clone(),
            Format::Json | Format::V8 => self.json.as_ref().clone(),
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct GraphReply<'a> {
    project_graph: &'a ProjectGraph,
    source_maps: &'a ConfigurationSourceMaps,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ListenerPush<'a> {
    project_graph: &'a ProjectGraph,
    source_maps: &'a ConfigurationSourceMaps,
    error: (),
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ErrorReply<'a> {
    error: &'a DaemonValue,
    project_graph: (),
    source_maps: (),
}

/// A revision for the host's own graph readers (sync generators, task
/// hashing, affected tasks), which `getCachedSerializedProjectGraphPromise`
/// serves from.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct GraphRevision<'a> {
    #[serde(rename = "type")]
    kind: &'static str,
    revision: Option<u32>,
    project_graph: Option<&'a ProjectGraph>,
    source_maps: Option<&'a ConfigurationSourceMaps>,
    configuration_errors: &'a [ConfigurationErrorOutput],
    errors: &'a [ErrorOutput],
    failure: Option<&'a str>,
}

/// Sets up the engine on the daemon's workspace context and starts keeping
/// the graph current.
pub fn start_engine(state: &Arc<State>) {
    let weak = Arc::downgrade(state);
    let read_inputs: Arc<ReadInputs> = {
        let weak = weak.clone();
        Arc::new(move || {
            let weak = weak.clone();
            async move {
                let value = call(&weak, "READ_GRAPH_INPUTS", DaemonValue::Null).await?;
                Ok(from_value::<NativeGraphInput>(&value)?)
            }
            .boxed()
        })
    };
    let resolve_plugins: Arc<ResolvePlugins> = {
        let weak = weak.clone();
        Arc::new(move |resolution: PluginResolution| {
            let weak = weak.clone();
            async move {
                let value = call(&weak, "RESOLVE_PLUGINS", to_value(&resolution)?).await?;
                Ok(from_value::<Vec<ResolvedPlugin>>(&value)?)
            }
            .boxed()
        })
    };
    let resolve_executors: Arc<ResolveExecutors> = {
        let weak = weak.clone();
        Arc::new(
            move |executors: Vec<String>, projects: IndexMap<String, ProjectConfiguration>| {
                let weak = weak.clone();
                async move {
                    let lookup = to_value(&ExecutorLookup {
                        executors,
                        projects,
                    })?;
                    let value = call(&weak, "RESOLVE_EXECUTORS", lookup).await?;
                    Ok(from_value::<HashMap<String, bool>>(&value)?)
                }
                .boxed()
            },
        )
    };
    let logging = weak.clone();
    let hooks = PluginHostHooks {
        on_log: Some(Arc::new(move |level, message| {
            log(format!("[plugin {level:?}] {message}"));
            if let Some(state) = logging.upgrade() {
                super::progress::plugin_log(&state, level, &message);
            }
        })),
        // The daemon's stdout and stderr are its log file.
        on_output: Some(Arc::new(|stream, chunk| {
            use std::io::Write;
            let _ = match stream {
                OutputStream::Stdout => std::io::stdout().write_all(&chunk),
                OutputStream::Stderr => std::io::stderr().write_all(&chunk),
            };
        })),
        on_spawned: None,
    };
    let registry = PluginRegistry::new(resolve_plugins, hooks, None, HostLimits::from_env());
    let engine = Arc::new(GraphEngine::new(registry, read_inputs, resolve_executors));
    engine.set_progress(super::progress::GraphProgress::new(weak.clone()));
    let (ops, queued) = tokio::sync::mpsc::unbounded_channel();
    *state.engine_ops.lock() = Some(ops);
    tokio::spawn(run_engine_ops(Arc::downgrade(&engine), queued));

    engine.start_watch(Arc::new(
        move |status: GraphStatus, generation, error: Option<String>| {
            log(format!(
                "[WATCHER]: Project graph {} (generation {generation}){}",
                status.as_str(),
                error.map(|e| format!(": {e}")).unwrap_or_default()
            ));
            // A finished build is served at once, so listeners and the graph
            // cache follow every change.
            if status != GraphStatus::Pending
                && let Some(state) = weak.upgrade()
            {
                tokio::spawn(async move {
                    served(&state).await;
                });
            }
        },
    ));
    let context = state.context();
    context.set_graph_engine(Some(Arc::clone(&engine)));
    let observed = Arc::downgrade(&engine);
    context.observe_changes(Some(Arc::new(move || {
        if let Some(engine) = observed.upgrade() {
            engine.invalidate();
        }
    })));
    engine.invalidate();
    tokio::spawn(Arc::clone(&engine).recompute(
        context.snapshotter(),
        Some(cache_path(state, "file-map.json")),
    ));
}

async fn call(state: &Weak<State>, method: &str, args: DaemonValue) -> anyhow::Result<DaemonValue> {
    let state = state
        .upgrade()
        .ok_or_else(|| anyhow::anyhow!("The daemon stopped"))?;
    state.call_host(method, args).await
}

fn cache_path(state: &State, file: &str) -> String {
    Path::new(&state.options.args.workspace_data_directory)
        .join(file)
        .display()
        .to_string()
}

/// What the JS host asks of the engine, applied in the order it asked.
pub enum EngineOp {
    /// Rebuild for a change only the host saw.
    Invalidate,
    WorkerEnv {
        env: HashMap<String, String>,
        spawn_env: HashMap<String, String>,
    },
}

/// Queues `op`; without an engine there is nothing to apply it to.
pub fn enqueue(state: &State, op: EngineOp) {
    if let Some(ops) = state.engine_ops.lock().as_ref() {
        let _ = ops.send(op);
    }
}

/// Bounds the wait on worker acknowledgements, as `envForwardTimeoutMs`
/// does, so a wedged worker cannot hold back a rebuild.
const ENV_FORWARD_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

async fn run_engine_ops(
    engine: std::sync::Weak<GraphEngine>,
    mut queued: tokio::sync::mpsc::UnboundedReceiver<EngineOp>,
) {
    while let Some(op) = queued.recv().await {
        let Some(engine) = engine.upgrade() else {
            return;
        };
        match op {
            EngineOp::Invalidate => engine.force_invalidate(),
            EngineOp::WorkerEnv { env, spawn_env } => {
                let Some(plugins) = engine.plugins().await else {
                    continue;
                };
                let forwards = plugins.plugins.iter().filter_map(|plugin| match &plugin.source {
                    PluginSource::Hosted(host) => {
                        let (env, spawn_env) = (env.clone(), spawn_env.clone());
                        Some(async move {
                            if let Err(failure) = host.set_worker_env(env, spawn_env).await {
                                log(format!(
                                    "Failed to forward env to plugin worker \"{}\": {failure:?}",
                                    plugin.name
                                ));
                            }
                        })
                    }
                    PluginSource::Core(_) => None,
                });
                if tokio::time::timeout(ENV_FORWARD_TIMEOUT, futures::future::join_all(forwards))
                    .await
                    .is_err()
                {
                    log(format!(
                        "Timed out forwarding the new env to plugin workers after {}ms; continuing without their acknowledgement.",
                        ENV_FORWARD_TIMEOUT.as_millis()
                    ));
                }
            }
        }
    }
}

/// `current`, with `id` hearing the build's progress meanwhile.
pub async fn current_for(state: &Arc<State>, id: u32, format: Format) -> Served {
    state.wait_for_graph(id, format);
    let served = current(state).await;
    state.stop_waiting_for_graph(id);
    served
}

/// The graph as of a request: the watch settled first, so a write made before
/// it is in the answer.
pub async fn current(state: &Arc<State>) -> Served {
    let settling = Arc::clone(state);
    let _ = tokio::task::spawn_blocking(move || {
        settling.take_and_forward(|| settling.context().settle())
    })
    .await;
    rebuild_if_cache_deleted(state).await;
    served(state).await
}

/// `resetInternalStateIfNxDepsMissing`: a graph cache deleted after it was
/// written is rebuilt from scratch, and written again.
async fn rebuild_if_cache_deleted(state: &Arc<State>) {
    if !state.cache_persisted.load(Ordering::SeqCst)
        || Path::new(&cache_path(state, "project-graph.json")).exists()
    {
        return;
    }
    state.cache_persisted.store(false, Ordering::SeqCst);
    log("The project graph cache was deleted; rebuilding the graph");
    *state.served.lock().await = None;
    *state.hasher.lock().await = None;
    *state.latest_build.lock() = None;
    if let Some(engine) = state.context().graph_engine() {
        engine.force_invalidate();
    }
}

/// The replies for the graph as of now, built once per revision.
pub async fn served(state: &Arc<State>) -> Served {
    let Some(engine) = state.context().graph_engine() else {
        return failure(state, "The project graph engine is not running").await;
    };
    let mut served = state.served.lock().await;
    let known = served.as_ref().and_then(|s| s.revision);
    match engine.current(known).await {
        Ok(current) => match current.build {
            Some(build) => {
                let fresh = commit(state, current.revision, &build).await;
                *served = Some(fresh.clone());
                fresh
            }
            None => served.clone().expect("a known revision was served before"),
        },
        Err(message) => {
            drop(served);
            failure(state, &message).await
        }
    }
}

/// Serves a new revision: replies, listeners, the graph cache and the host.
async fn commit(state: &Arc<State>, revision: u32, build: &Arc<BuiltGraph>) -> Served {
    let configuration_errors = build.configuration_errors();
    let errors = build.errors();
    let graph = build.graph();
    let source_maps = build.output().source_maps();
    let ok = configuration_errors.is_empty() && errors.is_empty();
    state.push_to_host(graph_revision_frame(GraphRevision {
        kind: "GRAPH_REVISION",
        revision: Some(revision),
        project_graph: Some(graph),
        source_maps: Some(source_maps),
        configuration_errors,
        errors,
        failure: None,
    }));
    if !ok {
        return error_served(state, Some(revision)).await;
    }
    *state.latest_build.lock() = Some((revision, Arc::clone(build)));

    let message_pack = reply::encode(
        &GraphReply {
            project_graph: graph,
            source_maps,
        },
        Format::MessagePack,
    )
    .unwrap_or_default();
    let output = Arc::clone(build.output());
    let file_map_cache = build.state().and_then(|state| state.file_map_cache());
    let paths = GraphCachePaths {
        project_graph: cache_path(state, "project-graph.json"),
        source_maps: cache_path(state, "source-maps.json"),
        file_map: cache_path(state, "file-map.json"),
    };
    let persisted = Arc::clone(state);
    let json = tokio::task::spawn_blocking(move || {
        let json = output.serialized().map(|serialized| {
            format!(
                "{{ \"error\": null, \"projectGraph\": {}, \"sourceMaps\": {} }}",
                serialized.project_graph, serialized.source_maps
            )
            .into_bytes()
        });
        let computed_at = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| d.as_millis() as i64);
        match write_graph_cache(&output, file_map_cache.as_deref(), &paths, computed_at) {
            Ok(()) => persisted.cache_persisted.store(true, Ordering::SeqCst),
            Err(e) => log(format!("Could not write the project graph cache: {e:#}")),
        }
        json
    })
    .await
    .map_err(|e| e.to_string())
    .and_then(|json| json)
    .unwrap_or_else(|message| reply::error("[REQUEST_PROJECT_GRAPH]", &message, Format::Json));

    for (id, format) in state.graph_listeners() {
        if let Ok(push) = reply::encode(
            &ListenerPush {
                project_graph: graph,
                source_maps,
                error: (),
            },
            format,
        ) {
            state.write_to_client(id, ClientOut::Bytes(frame(&push)));
        }
    }
    Served {
        revision: Some(revision),
        message_pack: Arc::new(message_pack),
        json: Arc::new(json),
    }
}

/// The reply to a build that failed outright, such as a plugin that would not
/// load. Not cached: the next request asks the engine again.
async fn failure(state: &Arc<State>, message: &str) -> Served {
    state.push_to_host(graph_revision_frame(GraphRevision {
        kind: "GRAPH_REVISION",
        revision: None,
        project_graph: None,
        source_maps: None,
        configuration_errors: &[],
        errors: &[],
        failure: Some(message),
    }));
    error_served(state, None).await
}

/// The error the TS daemon would reply with for this revision. Its classes
/// and messages are defined in JS, so the host builds it from the revision it
/// was just sent.
async fn error_served(state: &Arc<State>, revision: Option<u32>) -> Served {
    let error = match state.call_host("GRAPH_ERROR", DaemonValue::Null).await {
        Ok(error) => error,
        // Tied to no revision, so the next request asks again rather than
        // repeating a failure of the host.
        Err(e) => {
            return Served {
                revision: None,
                message_pack: Arc::new(reply::error(
                    "[REQUEST_PROJECT_GRAPH]",
                    &e.to_string(),
                    Format::MessagePack,
                )),
                json: Arc::new(reply::error(
                    "[REQUEST_PROJECT_GRAPH]",
                    &e.to_string(),
                    Format::Json,
                )),
            };
        }
    };
    let reply = ErrorReply {
        error: &error,
        project_graph: (),
        source_maps: (),
    };
    Served {
        revision,
        message_pack: Arc::new(reply::encode(&reply, Format::MessagePack).unwrap_or_default()),
        json: Arc::new(reply::encode(&reply, Format::Json).unwrap_or_default()),
    }
}

fn graph_revision_frame(revision: GraphRevision<'_>) -> Option<Frame> {
    crate::ipc::message_pack::encode(&revision)
        .ok()
        .map(|body| Frame::new(FrameKind::Control, 0, body))
}
