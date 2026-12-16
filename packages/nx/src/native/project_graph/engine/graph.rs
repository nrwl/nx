//! The engine a `WorkspaceContext` builds its graph with: its plugins, the
//! last build, and the recompute that keeps a watched graph current.

use futures::future::BoxFuture;
use std::collections::HashMap;
use std::future::Future;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use tokio::sync::Notify;

use super::build::{BuildError, build, diff_files};
use super::registry::{PluginEnvFailure, PluginRegistry, RegisteredPlugin, RegistryError};
use crate::plugins::isolation::error::{Failure, IsolatedPluginClientError};
use crate::plugins::isolation::launcher::SocketPathSource;
use crate::project_graph::assemble::built::{BuiltGraph, NativeGraphInput, record_hook};
use crate::project_graph::assemble::cache::read_file_map_cache;
use crate::project_graph::assemble::pipeline::{
    GraphState, PreviousBuild, ResolveExecutors, WorkspaceSnapshot,
};
use crate::project_graph::assemble::{GraphHook, OnHookSettled};
use crate::types::FileData;
use crate::workspace::context::Snapshotter;

/// Reads what a build takes from JS.
pub type ReadInputs =
    dyn Fn() -> BoxFuture<'static, anyhow::Result<NativeGraphInput>> + Send + Sync;

/// Hears which plugins a build runs, before any hook does.
pub type OnPluginsReady<'a> = dyn Fn(&[Arc<RegisteredPlugin>]) + Send + Sync + 'a;

/// Hears a watched build's progress, as the TS spinner reports it.
pub trait BuildProgress: Send + Sync {
    fn plugins_ready(&self, plugins: &[Arc<RegisteredPlugin>]);
    fn hook_settled(&self, hook: GraphHook, plugin: &str);
    /// The build ended, whether or not every hook settled.
    fn finished(&self);
}

/// Where a watched graph stands.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GraphStatus {
    /// Changed and rebuilding.
    Pending,
    Updated,
    Failed,
}

impl GraphStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Updated => "updated",
            Self::Failed => "failed",
        }
    }
}

/// Hears each status of a watched graph, with the generation of the files it
/// is for and, for `Failed`, why.
pub type OnStatus = Arc<dyn Fn(GraphStatus, u32, Option<String>) + Send + Sync>;

/// A watched graph's build. `revision` changes only when the graph is
/// rebuilt; `build` is unset for the revision the caller already has.
pub struct GraphRevision {
    pub revision: u32,
    pub build: Option<Arc<BuiltGraph>>,
}

pub struct GraphEngine {
    registry: PluginRegistry,
    read_inputs: Arc<ReadInputs>,
    resolve_executors: Arc<ResolveExecutors>,
    last: Mutex<Option<LastBuild>>,
    watch: Watch,
}

/// The recompute a watched engine runs whenever its context's files change.
#[derive(Default)]
struct Watch {
    /// Bumped by every change; a build is current while it matches.
    generation: AtomicU32,
    pending: AtomicBool,
    /// Set by a change outside the files, which rebuilds even when they are
    /// as the last build saw them.
    forced: AtomicBool,
    revisions: AtomicU32,
    started: AtomicBool,
    stopped: AtomicBool,
    wake: Notify,
    finished: Mutex<Option<Arc<Finished>>>,
    settled: Notify,
    on_status: Mutex<Option<OnStatus>>,
    progress: Mutex<Option<Arc<dyn BuildProgress>>>,
}

struct Finished {
    generation: u32,
    revision: u32,
    result: Result<Arc<BuiltGraph>, EngineFailure>,
}

/// Why a build failed. A plugin whose host failed keeps the host's error, so
/// JS can tell a worker that never started from a plugin that threw.
#[derive(Clone, Debug)]
pub enum EngineFailure {
    Host(IsolatedPluginClientError),
    Other(String),
}

impl std::fmt::Display for EngineFailure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Host(error) => write!(f, "{error}"),
            Self::Other(message) => f.write_str(message),
        }
    }
}

impl From<anyhow::Error> for EngineFailure {
    fn from(error: anyhow::Error) -> Self {
        match error.downcast::<BuildError>() {
            Ok(BuildError::Plugins(RegistryError::Load {
                failure: Failure::Client(error),
                ..
            })) => Self::Host(error),
            Ok(error) => Self::Other(error.to_string()),
            Err(error) => Self::Other(error.to_string()),
        }
    }
}

/// The last build without errors: its state, and the files it was built from,
/// which the next build diffs its own against.
#[derive(Clone)]
struct LastBuild {
    state: Arc<GraphState>,
    files: Arc<Vec<FileData>>,
}

impl GraphEngine {
    pub fn new(
        registry: PluginRegistry,
        read_inputs: Arc<ReadInputs>,
        resolve_executors: Arc<ResolveExecutors>,
    ) -> Self {
        Self {
            registry,
            read_inputs,
            resolve_executors,
            last: Mutex::new(None),
            watch: Watch::default(),
        }
    }

    /// Where workers started from now on listen.
    pub fn set_sockets(&self, sockets: SocketPathSource) {
        self.registry.set_sockets(sockets);
    }

    /// Sends `env` to the running plugin workers, and has later ones start
    /// with `spawn_env`. Returns the plugins that did not take it.
    pub async fn set_worker_env(
        &self,
        env: HashMap<String, String>,
        spawn_env: HashMap<String, String>,
    ) -> Vec<PluginEnvFailure> {
        self.registry.set_worker_env(env, spawn_env).await
    }

    fn status(&self, status: GraphStatus, generation: u32, error: Option<String>) {
        if let Some(on_status) = self.watch.on_status.lock().unwrap().as_ref() {
            on_status(status, generation, error);
        }
    }

    /// Marks the graph stale and wakes the recompute.
    pub fn invalidate(&self) {
        let generation = self.watch.generation.fetch_add(1, Ordering::SeqCst) + 1;
        if !self.watch.pending.swap(true, Ordering::SeqCst) {
            self.status(GraphStatus::Pending, generation, None);
        }
        self.watch.wake.notify_one();
    }

    /// Marks a watched graph stale for a change outside the files, such as
    /// the environment plugins run in.
    pub fn force_invalidate(&self) {
        if self.is_watched() {
            self.watch.forced.store(true, Ordering::SeqCst);
            self.invalidate();
        }
    }

    /// Whether the watched graph failed for the files as of now.
    pub fn latest_build_failed(&self) -> bool {
        let generation = self.watch.generation.load(Ordering::SeqCst);
        let finished = self.watch.finished.lock().unwrap();
        finished.as_ref().is_some_and(|f| {
            f.generation == generation && f.result.as_ref().map_or(true, |built| built.has_errors())
        })
    }

    pub fn is_watched(&self) -> bool {
        self.watch.started.load(Ordering::SeqCst)
    }

    /// Reports each watched build's progress to `progress`.
    pub fn set_progress(&self, progress: Arc<dyn BuildProgress>) {
        *self.watch.progress.lock().unwrap() = Some(progress);
    }

    /// Reports statuses to `on_status`. Returns whether the watch was not
    /// started before, so the caller starts its recompute.
    pub fn start_watch(&self, on_status: OnStatus) -> bool {
        *self.watch.on_status.lock().unwrap() = Some(on_status);
        !self.watch.started.swap(true, Ordering::SeqCst)
    }

    /// The generation of the files the watched graph is being built for.
    pub fn generation(&self) -> u32 {
        self.watch.generation.load(Ordering::SeqCst)
    }

    /// Rebuilds until the graph matches the latest change, one build at a time.
    pub async fn recompute(
        self: Arc<Self>,
        snapshot: Snapshotter,
        file_map_cache_path: Option<String>,
    ) {
        let progress = || self.watch.progress.lock().unwrap().clone();
        let on_settled = |hook, plugin: &str, duration| {
            record_hook(hook, plugin, duration);
            if let Some(progress) = progress() {
                progress.hook_settled(hook, plugin);
            }
        };
        let on_ready = |plugins: &[Arc<RegisteredPlugin>]| {
            if let Some(progress) = progress() {
                progress.plugins_ready(plugins);
            }
        };
        let build_ended = || {
            if let Some(progress) = progress() {
                progress.finished();
            }
        };
        loop {
            if self.watch.stopped.load(Ordering::SeqCst) {
                return;
            }
            // Read before the snapshot, so a change it races is built again.
            let generation = self.watch.generation.load(Ordering::SeqCst);
            let finished = self.watch.finished.lock().unwrap().clone();
            if finished.is_none() {
                // The first build loads plugins while the walk finishes.
                let snapshot = Arc::clone(&snapshot);
                let pending = async move {
                    let (files, reader) = tokio::task::spawn_blocking(move || snapshot())
                        .await
                        .expect("the workspace snapshot panicked");
                    WorkspaceSnapshot { files, reader }
                };
                let result = self
                    .run(
                        pending,
                        file_map_cache_path.as_deref(),
                        &on_settled,
                        &on_ready,
                    )
                    .await;
                build_ended();
                self.finish(Finished {
                    generation,
                    revision: self.watch.revisions.fetch_add(1, Ordering::SeqCst) + 1,
                    result: result.map(Arc::new).map_err(Into::into),
                });
            } else if finished
                .as_ref()
                .is_some_and(|f| f.generation != generation)
            {
                let (files, reader) = snapshot();
                let forced = self.watch.forced.swap(false, Ordering::SeqCst);
                let unchanged = finished.filter(|f| {
                    !forced
                        && f.result
                            .as_ref()
                            .is_ok_and(|built| same_files(built.files(), &files))
                });
                let finished = match unchanged {
                    Some(f) => Finished {
                        generation,
                        revision: f.revision,
                        result: f.result.clone(),
                    },
                    None => Finished {
                        generation,
                        revision: self.watch.revisions.fetch_add(1, Ordering::SeqCst) + 1,
                        result: {
                            let result = self
                                .run(
                                    std::future::ready(WorkspaceSnapshot { files, reader }),
                                    file_map_cache_path.as_deref(),
                                    &on_settled,
                                    &on_ready,
                                )
                                .await;
                            build_ended();
                            result.map(Arc::new).map_err(Into::into)
                        },
                    },
                };
                self.finish(finished);
            }
            if self.watch.generation.load(Ordering::SeqCst) == generation {
                self.watch.wake.notified().await;
            }
        }
    }

    /// Records a build and tells waiters, and the watcher when it is current.
    fn finish(&self, finished: Finished) {
        let generation = finished.generation;
        let failure = finished.result.as_ref().err().map(ToString::to_string);
        *self.watch.finished.lock().unwrap() = Some(Arc::new(finished));
        self.watch.settled.notify_waiters();
        if self.watch.generation.load(Ordering::SeqCst) == generation {
            self.watch.pending.store(false, Ordering::SeqCst);
            match failure {
                Some(error) => self.status(GraphStatus::Failed, generation, Some(error)),
                None => self.status(GraphStatus::Updated, generation, None),
            }
        }
    }

    /// Builds from `snapshot`, updating the last build without errors, or
    /// starting from the file map cache at `file_map_cache_path` without one.
    pub async fn run(
        &self,
        snapshot: impl Future<Output = WorkspaceSnapshot> + Send + 'static,
        file_map_cache_path: Option<&str>,
        on_settled: &OnHookSettled<'_>,
        on_plugins_ready: &OnPluginsReady<'_>,
    ) -> anyhow::Result<BuiltGraph> {
        let input = (self.read_inputs)().await?;
        let last = self.last.lock().unwrap().clone();
        let previous = |files: &[FileData]| match last {
            Some(last) => PreviousBuild {
                changes: Some(diff_files(&last.files, files)),
                state: Some(last.state),
                cache: None,
            },
            None => PreviousBuild {
                cache: file_map_cache_path
                    .and_then(|path| read_file_map_cache(std::path::Path::new(path)))
                    .map(Arc::new),
                ..Default::default()
            },
        };
        let built = build(
            &self.registry,
            input,
            snapshot,
            previous,
            self.resolve_executors.as_ref(),
            on_settled,
            on_plugins_ready,
        )
        .await?;
        let built = BuiltGraph::from(built.outcome);
        if let Some(state) = built.state() {
            *self.last.lock().unwrap() = Some(LastBuild {
                state: Arc::clone(state),
                files: Arc::clone(built.files()),
            });
        }
        Ok(built)
    }

    /// The watched graph for the files as of now, once it is rebuilt; without
    /// its build when that is `known_revision`.
    pub async fn current(
        &self,
        known_revision: Option<u32>,
    ) -> Result<GraphRevision, EngineFailure> {
        loop {
            let settled = self.watch.settled.notified();
            if self.watch.stopped.load(Ordering::SeqCst) {
                return Err(EngineFailure::Other(
                    "The project graph engine was disposed".into(),
                ));
            }
            let generation = self.watch.generation.load(Ordering::SeqCst);
            let finished = self.watch.finished.lock().unwrap().clone();
            if let Some(finished) = finished.filter(|f| f.generation == generation) {
                return match &finished.result {
                    Ok(built) => Ok(GraphRevision {
                        revision: finished.revision,
                        build: (known_revision != Some(finished.revision))
                            .then(|| Arc::clone(built)),
                    }),
                    Err(error) => Err(error.clone()),
                };
            }
            settled.await;
        }
    }

    /// Stops the recompute and wakes everything waiting on it.
    pub fn stop(&self) {
        self.watch.stopped.store(true, Ordering::SeqCst);
        self.watch.wake.notify_one();
        self.watch.settled.notify_waiters();
    }

    /// The plugins the last build loaded, for the task execution hooks.
    pub async fn plugins(&self) -> Option<Arc<super::registry::LoadedPlugins>> {
        self.registry.loaded().await
    }

    /// Stops the plugin workers.
    pub async fn dispose_plugins(&self) {
        self.registry.dispose().await;
    }
}

/// Whether two sorted file lists hold the same paths with the same hashes.
fn same_files(a: &[FileData], b: &[FileData]) -> bool {
    a.len() == b.len()
        && a.iter()
            .zip(b)
            .all(|(a, b)| a.file == b.file && a.hash == b.hash)
}
