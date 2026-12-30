//! What the client remembers of its graph hook calls: which createNodes ran last and
//! where, what each worker read, and what is being recorded.

use futures::FutureExt;
use futures::future::{BoxFuture, Shared};
use std::future::Future;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use tokio::runtime::Handle;
use tokio::sync::{oneshot, watch};

use super::cache::{CallReads, EvaluationCache, HandOver, HookArgs, HostEnv};
use super::messages::{
    CreateDependenciesPayload, CreateMetadataPayload, CreateNodesPayload, PluginWorkerLoadResult,
    PluginWorkerRequest, TracePayload,
};
use super::tracer::{TraceLog, Tracer};
use super::worker::lock;
use crate::native::plugins::public_api::CreateNodesContext;
use crate::native::plugins::recording::hurry_recordings;

type Work = Shared<BoxFuture<'static, ()>>;

/// The plugin cache, once the embedding process turned it on.
#[derive(Clone)]
pub struct Caching {
    pub cache: Arc<EvaluationCache>,
    pub tracer: Arc<Tracer>,
}

/// A createNodes call, whether or not a worker ran it.
pub(super) struct NodesCall {
    pub id: u64,
    pub config_files: Arc<Vec<String>>,
    pub context: Arc<CreateNodesContext>,
    /// The entry it was answered from or stored as.
    pub stamp: Mutex<Option<String>>,
    pub failure: Mutex<Option<NodesFailure>>,
}

/// How a createNodes call failed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum NodesFailure {
    Error,
    /// No worker was running by then.
    WorkerStopped,
}

/// The hooks a plugin was set up with, as far as caching them goes.
#[derive(Debug, Clone, Copy, Default)]
pub(super) struct Offered {
    pub nodes: bool,
    pub dependencies: bool,
    pub metadata: bool,
    pub standalone_dependencies: bool,
    pub standalone_metadata: bool,
}

impl Offered {
    pub fn of(loaded: &PluginWorkerLoadResult) -> Self {
        Self {
            nodes: loaded
                .create_nodes_pattern
                .as_ref()
                .is_some_and(|pattern| pattern.raw().is_truthy()),
            dependencies: loaded.has_create_dependencies,
            metadata: loaded.has_create_metadata,
            standalone_dependencies: loaded.standalone_dependencies,
            standalone_metadata: loaded.standalone_metadata,
        }
    }

    /// Until a plugin says otherwise, a hook may read state that an earlier one left
    /// in the worker.
    pub fn reads_nodes_state(&self, args: &HookArgs) -> bool {
        self.nodes
            && match args {
                HookArgs::CreateNodes { .. } => false,
                HookArgs::CreateDependencies { .. } => !self.standalone_dependencies,
                HookArgs::CreateMetadata { .. } => !self.standalone_metadata,
            }
    }

    /// A createMetadata that is not standalone can read state createDependencies
    /// leaves in the worker, which a cache hit would skip.
    pub fn caches_dependencies(&self) -> bool {
        self.dependencies && (!self.metadata || self.standalone_metadata)
    }

    /// A metadata entry records none of the earlier graph hooks' reads.
    fn caches_metadata(&self) -> bool {
        self.standalone_metadata || (!self.nodes && !self.dependencies)
    }

    /// `args` with what its entry is keyed on, or `None` when it is not cached.
    pub fn cached(&self, args: &HookArgs, nodes: Option<&NodesCall>) -> Option<HookArgs> {
        let mut args = args.clone();
        let state = self.reads_nodes_state(&args);
        match &mut args {
            HookArgs::CreateNodes { .. } => {}
            HookArgs::CreateDependencies { nodes_stamp, .. } => {
                if !self.caches_dependencies() {
                    return None;
                }
                if state {
                    *nodes_stamp = Some(lock(&nodes?.stamp).clone()?);
                }
            }
            HookArgs::CreateMetadata { .. } => {
                if !self.caches_metadata() {
                    return None;
                }
            }
        }
        Some(args)
    }
}

pub(super) fn request_of(args: &HookArgs, trace: TracePayload) -> PluginWorkerRequest {
    match args.clone() {
        HookArgs::CreateNodes {
            config_files,
            context,
        } => PluginWorkerRequest::CreateNodes {
            payload: CreateNodesPayload {
                config_files,
                context,
                trace,
            },
        },
        HookArgs::CreateDependencies { context, .. } => PluginWorkerRequest::CreateDependencies {
            payload: CreateDependenciesPayload { context, trace },
        },
        HookArgs::CreateMetadata { graph, context } => PluginWorkerRequest::CreateMetadata {
            payload: CreateMetadataPayload {
                graph,
                context,
                trace,
            },
        },
    }
}

/// What one worker has done since it started.
#[derive(Default)]
pub(super) struct WorkerRun {
    /// The client env the worker started under. A later one reaches the worker too,
    /// but what it loaded may hold the old values.
    pub env_generation: u32,
    /// When a traced worker started loading the plugin.
    pub load_started: Option<i64>,
    state: Mutex<RunState>,
    load_checked: OnceLock<Work>,
}

#[derive(Default)]
struct RunState {
    trace: Option<Arc<TraceLog>>,
    /// It holds modules and memos from a call it answered, which a later call uses
    /// without reading.
    served: bool,
    /// It answered a call that was not traced, so what it loaded then is in no entry.
    untraced: bool,
    /// Whether every call it answered was stored from a run with plugin caches off.
    unrecorded: bool,
    recorded: Vec<(CallReads, i64)>,
    nodes_ran: Option<u64>,
}

impl WorkerRun {
    pub fn new(env_generation: u32, load_started: Option<i64>, trace: Option<TraceLog>) -> Self {
        let state = RunState {
            trace: trace.map(Arc::new),
            ..Default::default()
        };
        Self {
            env_generation,
            load_started,
            state: Mutex::new(state),
            load_checked: OnceLock::new(),
        }
    }

    pub fn trace(&self) -> Option<Arc<TraceLog>> {
        lock(&self.state).trace.clone()
    }

    pub fn drop_trace(&self) {
        lock(&self.state).trace = None;
    }

    pub fn check_load(&self, work: BoxFuture<'static, ()>) {
        let _ = self.load_checked.set(work.shared());
    }

    /// Resolves once the trace is dropped if the worker loaded untraced. Every call's
    /// trace includes the load.
    pub async fn load_checked(&self) {
        if let Some(work) = self.load_checked.get() {
            work.clone().await;
        }
    }

    /// Whether what it holds from earlier calls is unknown.
    pub fn needs_replacing(&self) -> bool {
        let state = lock(&self.state);
        state.served && (state.untraced || state.unrecorded || state.recorded.is_empty())
    }

    pub fn ran_untraced(&self) -> bool {
        lock(&self.state).untraced
    }

    pub fn earlier_calls(&self) -> Vec<(CallReads, i64)> {
        lock(&self.state).recorded.clone()
    }

    pub fn answered(&self, traced: bool) {
        let mut state = lock(&self.state);
        state.served = true;
        state.untraced |= !traced;
    }

    /// Keeps what a stored call read, or with `None` notes one that was not stored
    /// from a run with plugin caches off.
    pub fn record(&self, call: Option<(CallReads, i64)>) {
        let mut state = lock(&self.state);
        match call {
            Some(call) if !state.unrecorded => state.recorded.push(call),
            _ => {
                state.unrecorded = true;
                state.recorded.clear();
            }
        }
    }

    pub fn nodes_ran(&self) -> Option<u64> {
        lock(&self.state).nodes_ran
    }

    pub fn run_nodes(&self, id: u64) {
        lock(&self.state).nodes_ran = Some(id);
    }
}

/// Stores what the worker answered when it loaded, once that delays no call.
pub(super) type StoreLoad = Box<dyn FnOnce(HandOver) -> BoxFuture<'static, ()> + Send>;

#[derive(Default)]
pub(super) struct GraphCalls {
    pub caching: OnceLock<Caching>,
    env: Mutex<Arc<HostEnv>>,
    pub offered: Mutex<Offered>,
    latest_nodes: Mutex<Option<Arc<NodesCall>>>,
    active: AtomicUsize,
    started: AtomicU64,
    /// The last call being stored, which the next one may build on.
    recording: Mutex<Option<Work>>,
    handovers: Mutex<Vec<oneshot::Receiver<()>>>,
    pub store_load: Mutex<Option<StoreLoad>>,
    /// The hooks it was set up with before its worker started, and whether its
    /// manifest declared them.
    pub expected: Mutex<Option<(PluginWorkerLoadResult, bool)>>,
    runtime: OnceLock<Handle>,
}

/// A hook call that a worker is answering.
pub(super) struct ActiveCall<'a>(&'a AtomicUsize);

impl Drop for ActiveCall<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

impl GraphCalls {
    pub fn bind(&self, runtime: Handle) {
        let _ = self.runtime.set(runtime);
    }

    pub fn set_env(&self, env: HostEnv) {
        *lock(&self.env) = Arc::new(env);
    }

    pub fn env(&self) -> Arc<HostEnv> {
        lock(&self.env).clone()
    }

    /// The cache, if it is on under `env`.
    pub fn caching(&self, env: &HostEnv) -> Option<&Caching> {
        self.caching.get().filter(|_| env.enabled)
    }

    /// Makes this the latest createNodes call, whenever earlier ones finish.
    pub fn start_nodes(
        &self,
        config_files: Arc<Vec<String>>,
        context: Arc<CreateNodesContext>,
    ) -> Arc<NodesCall> {
        let mut latest = lock(&self.latest_nodes);
        let call = Arc::new(NodesCall {
            id: latest.as_ref().map_or(0, |call| call.id + 1),
            config_files,
            context,
            stamp: Mutex::default(),
            failure: Mutex::default(),
        });
        *latest = Some(call.clone());
        call
    }

    pub fn latest_nodes(&self) -> Option<Arc<NodesCall>> {
        lock(&self.latest_nodes).clone()
    }

    pub fn begin_call(&self) -> ActiveCall<'_> {
        self.started.fetch_add(1, Ordering::SeqCst);
        self.active.fetch_add(1, Ordering::SeqCst);
        ActiveCall(&self.active)
    }

    pub fn is_only_call(&self) -> bool {
        self.active.load(Ordering::SeqCst) == 1
    }

    pub fn started_calls(&self) -> u64 {
        self.started.load(Ordering::SeqCst)
    }

    /// Runs `work` in the background. It drops what it is given once it needs nothing
    /// more from the embedding process.
    pub fn in_background(
        &self,
        work: impl FnOnce(HandOver) -> BoxFuture<'static, ()>,
    ) -> Option<Work> {
        let runtime = self.runtime.get()?;
        let (handed_over, receiver) = oneshot::channel();
        lock(&self.handovers).push(receiver);
        let task = runtime.spawn(work(handed_over));
        Some(async move { drop(task.await) }.boxed().shared())
    }

    /// Lets the hook answer now. The next call waits for `work`.
    pub fn record(&self, work: impl FnOnce(HandOver) -> BoxFuture<'static, ()>) {
        *lock(&self.recording) = self.in_background(work);
    }

    pub async fn recorded(&self) {
        let recording = lock(&self.recording).clone();
        let Some(recording) = recording.filter(|work| work.peek().is_none()) else {
            return;
        };
        let _waiting = Waiting::start();
        recording.await;
    }

    pub fn flush_load_store(&self) {
        let store = lock(&self.store_load).take();
        if let Some(store) = store {
            self.in_background(store);
        }
    }

    /// Resolves once no recording needs the embedding process. One that exits before
    /// then loses them.
    pub fn handed_over(&self) -> impl Future<Output = ()> + Send + use<> {
        let handovers = std::mem::take(&mut *lock(&self.handovers));
        async move {
            for handover in handovers {
                // Dropping the sender is the signal.
                let _ = handover.await;
            }
        }
    }
}

/// Has recordings not wait for more calls to be recorded with them.
struct Waiting;

impl Waiting {
    fn start() -> Self {
        let _ = hurry_recordings(true);
        Self
    }
}

impl Drop for Waiting {
    fn drop(&mut self) {
        let _ = hurry_recordings(false);
    }
}

/// How many plugins are loading.
static LOADING: OnceLock<watch::Sender<usize>> = OnceLock::new();

pub(super) struct Loading;

impl Loading {
    pub fn start() -> Self {
        Self::count().send_modify(|loading| *loading += 1);
        Self
    }

    fn count() -> &'static watch::Sender<usize> {
        LOADING.get_or_init(|| watch::Sender::new(0))
    }

    /// Resolves once no plugin is loading. The build waits for those.
    pub async fn done() {
        let _ = Self::count()
            .subscribe()
            .wait_for(|loading| *loading == 0)
            .await;
    }
}

impl Drop for Loading {
    fn drop(&mut self) {
        Self::count().send_modify(|loading| *loading -= 1);
    }
}
