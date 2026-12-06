use crate::native::metrics::collector::TaskProcessRegistrar;
use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::rc::Rc;
use std::sync::{Arc, Mutex};

use futures::FutureExt;
use futures::future::LocalBoxFuture;
use napi::bindgen_prelude::*;
use napi::threadsafe_function::ThreadsafeFunction;
use serde_json::Value;
use tokio::sync::{mpsc, oneshot};

use crate::native::cache::cache::NxCache;
use crate::native::cache::http_remote_cache::HttpRemoteCache;
use crate::native::db::connection::NxDbConnection;
use crate::native::tasks::hash_planner::HashPlanner;
use crate::native::tasks::task_hasher::TaskHasher;
use crate::native::tasks::task_invocation_tracker::TaskInvocationTracker;
use crate::native::tasks::types::TaskGraph;

use super::core::{
    BatchGraph, EstimatesSource, LivePids, Orchestrator, OrchestratorConfig, ProbeVerdict,
    ProcessEnv, ProducerWait, ReadyWait, ReadyWhenInputs, RemoteCache, RemoteCacheSource,
    StartOutcome, TaskRows, TaskStatic, kill_live_pids,
};
use super::graph::{IndexedTaskGraph, OrchestratorTaskGraph};
use super::hashing::{NativeHasher, TaskHashing};
use super::host::{Host, TaskResult};
use super::schedule_napi::NativeScheduledBatch;
use crate::native::tasks::js_value::JsValue;
use crate::native::tasks::running_tasks_service::RunningTasksService;
use crate::native::tasks::task_history::NxTaskHistory;
use crate::native::tasks::types::TaskTarget;
use std::time::Duration;

#[napi(object)]
pub struct HostCall {
    pub kind: String,
    pub payload: Value,
}

/// Called `(call)`, not Node-style (`CalleeHandled = false`), and weak: a
/// pending call into the orchestrator keeps the event loop alive, not the host.
type HostFn = ThreadsafeFunction<HostCall, Promise<Value>, HostCall, Status, false, true>;

struct TsfnHost(HostFn);

impl Host for TsfnHost {
    fn call(
        &self,
        kind: &'static str,
        payload: Value,
    ) -> LocalBoxFuture<'_, anyhow::Result<Value>> {
        async move {
            let start = crate::native::profiler::start();
            let promise = self
                .0
                .call_async(HostCall {
                    kind: kind.to_string(),
                    payload,
                })
                .await
                .map_err(|e| anyhow::anyhow!("{}", e.reason))?;
            let result = promise.await.map_err(|e| anyhow::anyhow!("{}", e.reason));
            if start.is_some() {
                crate::native::profiler::record(&format!("orchestrator:host:{kind}"), start);
            }
            result
        }
        .boxed_local()
    }
}

#[napi(object)]
pub struct NativeOrchestratorTaskStatic {
    pub executor_name: Option<String>,
    pub executor_name_error: Option<String>,
    pub has_batch_implementation: bool,
    pub prefer_batch: bool,
    pub batch_info_error: Option<String>,
    pub has_ready_when_config: bool,
    pub has_outputs: bool,
    pub overrides_hash: String,
    /// Hashed before the run, as `hashTasksThatDoNotDependOnOutputsOfOtherTasks` does
    pub hash: Option<String>,
    /// `hashTaskCommand`, for a task without a custom hasher
    pub command_hash: Option<String>,
    /// `getOwnerTargetForTask`, where it found an atomized target group
    pub env_owner_target: Option<Vec<String>>,
    /// `getTaskLaunchSettings`' `streamOutput`
    pub stream_output: bool,
    /// What `runCommandsOptionsForTask` merges, as JSON, when JSON carries it exactly
    pub run_commands_options: Option<String>,
    /// `forkMessage`, for a task `launchTask` forks
    pub fork_message: Option<String>,
    /// `!pipeOutputCapture`: under `NX_NATIVE_COMMAND_RUNNER=false`, its fork
    /// writes its own output
    pub direct_output: bool,
    /// What `getReadyWhenInputs` reads, as JSON, with its schema in `readyWhenSchemas`
    pub ready_when_inputs: Option<String>,
}

#[napi(object)]
pub struct NativeOrchestratorOptions {
    /// Something in JS listens for task pids; see `TaskIOService`
    pub notify_task_pids: bool,
    /// Something in JS listens for task hash inputs; see `TaskIOService`
    pub collect_task_inputs: bool,
    pub workspace_root: String,
    /// `process.execPath`
    pub exec_path: String,
    /// `[execPath, ...execArgv, cli]`, which forked executors run
    pub fork_argv: Vec<String>,
    /// `process.cwd()`, where forked executors run
    pub fork_cwd: String,
    pub parallel: u32,
    pub bail: bool,
    pub do_not_skip_cache: bool,
    pub capture_stderr: bool,
    pub tui_enabled: bool,
    /// `printsTaskOutput(resolvedOutputStyle)`
    pub prints_task_output: bool,
    /// `picocolors`' `isColorSupported`
    pub color_supported: bool,
    pub cache_failures: bool,
    pub batch: Option<bool>,
    pub initiating_task_ids: Vec<String>,
    /// `initiatingProject`
    pub initiating_project: Option<String>,
    /// Where ready signals go, when a task signals and Rust takes them
    pub ready_signal_socket: Option<String>,
    /// Why JS could not give a socket
    pub ready_signal_socket_error: Option<String>,
    pub hashing_deferred_task_ids: Vec<String>,
    pub probed_producers: HashMap<String, Vec<String>>,
    /// `getReadyProducerIds` per task, from the full graph
    pub ready_producers: HashMap<String, Vec<String>>,
    /// `getReadyWhenWait` per producer in `readyProducers`
    pub producer_waits: HashMap<String, NativeProducerWait>,
    /// Producers anything in the full graph waits on
    pub waited_producers: Vec<String>,
    /// Producers in `readyProducers` whose check may report a URL
    pub ready_url_producers: Vec<String>,
    /// The executor schemas the tasks' `readyWhenInputs` name by index
    pub ready_when_schemas: Vec<String>,
    /// Absent under WASM, where invocations are not tracked
    pub invocation_root_pid: Option<u32>,
    pub invocation_ancestor_pids: Vec<u32>,
}

/// `getReadyWhenWait` for one producer
#[napi(object)]
pub struct NativeProducerWait {
    #[napi(ts_type = "'wait' | 'none' | 'invalid'")]
    pub kind: String,
    /// For `wait`, and for `invalid` the wait for a row owned elsewhere
    pub timeout_ms: Option<f64>,
    pub timeout_message: Option<String>,
    /// For `invalid`: what it threw, and whether that was an `InvalidReadyWhenError`
    pub message: Option<String>,
    pub invalid_ready_when: Option<bool>,
}

fn to_producer_wait(w: NativeProducerWait) -> ProducerWait {
    let wait = || ReadyWait {
        timeout: Duration::from_millis(w.timeout_ms.unwrap_or(0.0) as u64),
        timeout_message: w.timeout_message.clone().unwrap_or_default(),
    };
    match w.kind.as_str() {
        "wait" => ProducerWait::Wait(wait()),
        "invalid" => ProducerWait::Invalid {
            message: w.message.clone().unwrap_or_default(),
            invalid_ready_when: w.invalid_ready_when.unwrap_or(false),
            row_wait: wait(),
        },
        _ => ProducerWait::None,
    }
}

#[napi(object)]
pub struct NativeStartOutcome {
    pub started: bool,
    /// Another Nx process runs it
    pub shared: bool,
    pub terminal_output: String,
}

#[napi(object)]
pub struct NativeProbeVerdict {
    pub ready: bool,
    pub url: Option<String>,
    pub message: Option<String>,
    /// A `NotReadyError`: it exited or was stopped before a verdict
    pub not_ready: Option<bool>,
}

#[napi(object)]
pub struct NativeTaskStatusEntry {
    pub task_id: String,
    #[napi(ts_type = "string")]
    pub status: String,
}

#[napi(object)]
pub struct NativeTaskResult {
    pub task_id: String,
    #[napi(ts_type = "string")]
    pub status: String,
    pub code: i32,
    pub terminal_output: Option<String>,
}

fn status_name(status: super::host::TaskStatus) -> String {
    serde_json::to_value(status)
        .ok()
        .and_then(|v| v.as_str().map(str::to_string))
        .unwrap_or_default()
}

fn to_native_result(r: TaskResult) -> NativeTaskResult {
    NativeTaskResult {
        task_id: r.task_id,
        status: status_name(r.status),
        code: r.code,
        terminal_output: r.terminal_output,
    }
}

type Job = Box<dyn FnOnce(Rc<Orchestrator>) -> LocalBoxFuture<'static, ()> + Send>;

#[napi]
pub struct NativeTaskOrchestrator {
    jobs: Option<mpsc::UnboundedSender<Job>>,
    live_pids: LivePids,
}

impl NativeTaskOrchestrator {
    /// Queues the job now, on the JS thread, so jobs run in the order JS
    /// calls them; the promise resolves with its result
    fn run_job<'env, T: ToNapiValue + Send + 'static>(
        &self,
        env: &'env Env,
        f: impl FnOnce(Rc<Orchestrator>) -> LocalBoxFuture<'static, anyhow::Result<T>> + Send + 'static,
    ) -> Result<PromiseRaw<'env, T>> {
        let (tx, rx) = oneshot::channel();
        let job: Job = Box::new(move |o| {
            async move {
                let result = std::panic::AssertUnwindSafe(f(Rc::clone(&o)))
                    .catch_unwind()
                    .await
                    .unwrap_or_else(|payload| {
                        let message = super::core::panic_message(&*payload);
                        o.record_panic(&message);
                        Err(anyhow::anyhow!("The task orchestrator panicked: {message}"))
                    });
                let _ = tx.send(result);
            }
            .boxed_local()
        });
        // Rejects rather than throws, so `.catch()` on the call sees it
        let sent = match self.jobs.as_ref() {
            None => Err("The task orchestrator was disposed"),
            Some(jobs) => jobs
                .send(job)
                .map_err(|_| "The task orchestrator has stopped"),
        };
        env.spawn_future(async move {
            sent.map_err(Error::from_reason)?;
            rx.await
                .map_err(|_| Error::from_reason("The task orchestrator has stopped"))?
                .map_err(|e| Error::from_reason(format!("{:#}", e)))
        })
    }
}

impl NativeTaskOrchestrator {
    /// For calls JS makes synchronously. Only for jobs that never call the
    /// host: the JS thread is blocked until the job finishes.
    fn run_job_blocking<T: Send + 'static>(
        &self,
        f: impl FnOnce(Rc<Orchestrator>) -> T + Send + 'static,
    ) -> Result<T> {
        let (tx, rx) = oneshot::channel();
        let job: Job = Box::new(move |o| {
            let _ = tx.send(f(o));
            async {}.boxed_local()
        });
        self.jobs
            .as_ref()
            .ok_or_else(|| Error::from_reason("The task orchestrator was disposed"))?
            .send(job)
            .map_err(|_| Error::from_reason("The task orchestrator has stopped"))?;
        rx.blocking_recv()
            .map_err(|_| Error::from_reason("The task orchestrator has stopped"))
    }
}

fn to_batch_graph(o: &Orchestrator, batch: NativeScheduledBatch) -> anyhow::Result<BatchGraph> {
    let idxs = |ids: &[String]| {
        ids.iter()
            .map(|id| o.task_idx(id))
            .collect::<anyhow::Result<Vec<_>>>()
    };
    Ok(BatchGraph {
        tasks: idxs(&batch.task_ids)?,
        roots: idxs(&batch.roots)?,
        id: batch.id,
        executor_name: batch.executor_name,
        dependencies: batch.dependencies,
        continuous_dependencies: batch.continuous_dependencies,
    })
}

#[napi]
impl NativeTaskOrchestrator {
    #[napi(constructor)]
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        graph: OrchestratorTaskGraph,
        statics: Vec<NativeOrchestratorTaskStatic>,
        options: NativeOrchestratorOptions,
        #[napi(ts_arg_type = "ExternalObject<NxDbConnection> | null")] db: Option<
            &External<Arc<Mutex<NxDbConnection>>>,
        >,
        // Task history lives in the shared db, `db` is the checkout's own
        #[napi(ts_arg_type = "ExternalObject<NxDbConnection> | null")] history_db: Option<
            &External<Arc<Mutex<NxDbConnection>>>,
        >,
        cache: &NxCache,
        // The in-process hasher's, so tasks without a custom hasher hash here
        hasher: Option<&TaskHasher>,
        planner: Option<&HashPlanner>,
        #[napi(ts_arg_type = "ExternalObject<TaskGraph> | null")] hash_graph: Option<
            &External<TaskGraph>,
        >,
        #[napi(ts_arg_type = "(call: HostCall) => Promise<any>")] host: HostFn,
        #[napi(ts_arg_type = "ExternalObject<TaskProcessRegistrar> | null")] task_processes: Option<
            &External<TaskProcessRegistrar>,
        >,
        tui: Option<&crate::native::tui::lifecycle::AppLifeCycle>,
    ) -> Result<Self> {
        let graph =
            Arc::new(IndexedTaskGraph::new(graph).map_err(|e| Error::from_reason(e.to_string()))?);
        if statics.len() != graph.len() {
            return Err(Error::from_reason(
                "Task statics are not aligned with the task graph",
            ));
        }
        let schemas: Vec<Option<Arc<JsValue>>> = options
            .ready_when_schemas
            .iter()
            .map(|schema| serde_json::from_str(schema).ok().map(Arc::new))
            .collect();
        let statics: Vec<TaskStatic> = statics
            .into_iter()
            .map(|s| TaskStatic {
                ready_when: s
                    .ready_when_inputs
                    .and_then(|json| ReadyWhenInputs::parse(&json, &schemas))
                    .map(Arc::new),
                executor_name: match s.executor_name_error {
                    Some(e) => Err(e),
                    None => Ok(s.executor_name),
                },
                batch_info: match s.batch_info_error {
                    Some(e) => Err(e),
                    None => Ok((s.has_batch_implementation, s.prefer_batch)),
                },
                has_ready_when_config: s.has_ready_when_config,
                has_outputs: s.has_outputs,
                overrides_hash: s.overrides_hash,
                hash: s.hash,
                command_hash: s.command_hash,
                env_owner_target: s.env_owner_target.and_then(|t| {
                    let mut t = t.into_iter();
                    Some((t.next()?, t.next()))
                }),
                stream_output: s.stream_output,
                run_commands_options: s.run_commands_options,
                fork_message: s.fork_message,
                direct_output: s.direct_output,
            })
            .collect();
        let config = OrchestratorConfig {
            task_processes: task_processes.map(|r| (**r).clone()),
            notify_task_pids: options.notify_task_pids,
            parallel: options.parallel as usize,
            bail: options.bail,
            do_not_skip_cache: options.do_not_skip_cache,
            capture_stderr: options.capture_stderr,
            tui_enabled: options.tui_enabled,
            prints_task_output: options.prints_task_output,
            pty_supported: pty_supported(),
            color_supported: options.color_supported,
            workspace_root: options.workspace_root.into(),
            exec_path: options.exec_path,
            fork_argv: options.fork_argv,
            fork_cwd: options.fork_cwd,
            // `process.env` writes reach the process's env
            process_env: ProcessEnv(Arc::new(
                std::env::vars_os()
                    .map(|(k, v)| (k.to_string_lossy().into(), v.to_string_lossy().into()))
                    .collect(),
            )),
            collect_task_inputs: options.collect_task_inputs,
            cache_failures: options.cache_failures,
            batch_option: options.batch,
            initiating_task_ids: options.initiating_task_ids.into_iter().collect(),
            // JS tests it for truth
            initiating_project: options.initiating_project.filter(|p| !p.is_empty()),
            ready_signal_socket: match (
                options.ready_signal_socket,
                options.ready_signal_socket_error,
            ) {
                (_, Some(error)) => Some(Err(error)),
                (path, None) => path.map(Ok),
            },
            hashing_deferred_task_ids: options
                .hashing_deferred_task_ids
                .into_iter()
                .collect::<HashSet<_>>(),
            probed_producers: options.probed_producers,
            ready_producers: options.ready_producers,
            producer_waits: options
                .producer_waits
                .into_iter()
                .map(|(id, w)| (id, to_producer_wait(w)))
                .collect(),
            waited_producers: options.waited_producers.into_iter().collect(),
            ready_url_producers: options.ready_url_producers.into_iter().collect(),
            live_pids: LivePids::default(),
            tui: tui.cloned(),
        };
        let live_pids = Arc::clone(&config.live_pids);
        let db = db.map(|db| Arc::clone(db));
        let history_db = history_db.map(|db| Arc::clone(db));
        let cache = Arc::new(cache.clone());
        let hashing = match (hasher, planner, hash_graph) {
            (Some(hasher), Some(planner), Some(graph)) => Some(Arc::new(NativeHasher {
                hasher: hasher.clone(),
                planner: planner.clone(),
                graph: (**graph).clone(),
                cwd: std::env::current_dir()?.to_string_lossy().into_owned(),
            })
                as Arc<dyn TaskHashing>),
            _ => None,
        };
        let tracker_ids = options
            .invocation_root_pid
            .map(|root| (root, options.invocation_ancestor_pids));

        let (jobs_tx, mut jobs_rx) = mpsc::unbounded_channel::<Job>();
        std::thread::Builder::new()
            .name("nx-task-orchestrator".into())
            .spawn(move || {
                let runtime = tokio::runtime::Builder::new_current_thread()
                    .enable_time()
                    .enable_io()
                    .build()
                    .expect("the task orchestrator runtime");
                let local = tokio::task::LocalSet::new();
                local.block_on(&runtime, async move {
                    let tracker = match (&db, tracker_ids) {
                        (Some(db), Some((root, ancestors))) => TaskInvocationTracker::new(
                            &External::new(Arc::clone(db)),
                            root,
                            ancestors,
                        )
                        .ok(),
                        _ => None,
                    };
                    let estimates_source = history_db
                        .and_then(|db| NxTaskHistory::new(&External::new(db)).ok())
                        .map(|history| {
                            Box::new(move |targets: Vec<TaskTarget>| {
                                history.get_estimated_task_timings(targets)
                            }) as EstimatesSource
                        });
                    let rows = db
                        .and_then(|db| RunningTasksService::new(&External::new(db)).ok())
                        .map(|rows| Box::new(RefCell::new(rows)) as Box<dyn TaskRows>);
                    let orchestrator = Orchestrator::new(
                        Rc::new(TsfnHost(host)),
                        graph,
                        config,
                        statics,
                        tracker,
                        rows,
                        estimates_source,
                        cache,
                        Some(Box::new(|| {
                            Rc::new(Arc::new(HttpRemoteCache::new())) as Rc<dyn RemoteCache>
                        }) as RemoteCacheSource),
                        hashing,
                    );
                    while let Some(job) = jobs_rx.recv().await {
                        tokio::task::spawn_local(job(Rc::clone(&orchestrator)));
                    }
                });
            })
            .map_err(|e| Error::from_reason(e.to_string()))?;

        Ok(Self {
            jobs: Some(jobs_tx),
            live_pids,
        })
    }

    #[napi]
    pub fn init<'env>(&self, env: &'env Env) -> Result<PromiseRaw<'env, ()>> {
        self.run_job(env, |o| async move { o.init().await }.boxed_local())
    }

    /// `run()`: init, the loops until done or stopped, then cleanup
    #[napi]
    pub fn run<'env>(
        &self,
        env: &'env Env,
        discrete: u32,
        continuous: u32,
    ) -> Result<PromiseRaw<'env, Vec<NativeTaskStatusEntry>>> {
        self.run_job(env, move |o| {
            async move {
                o.init().await?;
                let this = Rc::clone(&o);
                // Spawned: a stop must not cancel a batch the coordinator awaits
                let mut loops =
                    o.spawn(
                        async move { this.run_loops(discrete as usize, continuous as usize).await },
                    );
                let stopped = tokio::select! {
                    r = &mut loops => {
                        if let Ok(Ok(Err(e))) = r {
                            // The loops left running must start nothing more
                            o.request_stop();
                            return Err(e);
                        }
                        false
                    }
                    _ = o.stopped() => true,
                };
                o.finish().await?;
                o.cleanup().await?;
                if stopped {
                    // A batch reports its stopped tasks; the rest of the loops
                    // are left behind, as JS's Promise.race leaves them
                    o.running_batch_done().await;
                }
                if let Some(message) = o.panic() {
                    anyhow::bail!("The task orchestrator panicked: {message}");
                }
                Ok(o.completed_tasks()
                    .into_iter()
                    .map(|(task_id, status)| NativeTaskStatusEntry {
                        task_id,
                        status: status_name(status),
                    })
                    .collect())
            }
            .boxed_local()
        })
    }

    /// Stops the run; resolves once cleanup has run
    #[napi]
    pub fn stop<'env>(&self, env: &'env Env) -> Result<PromiseRaw<'env, ()>> {
        self.run_job(env, |o| {
            async move {
                if o.request_stop() {
                    o.cleanup().await?;
                }
                Ok(())
            }
            .boxed_local()
        })
    }

    #[napi]
    pub fn process_tasks<'env>(
        &self,
        env: &'env Env,
        task_ids: Vec<String>,
    ) -> Result<PromiseRaw<'env, ()>> {
        self.run_job(env, move |o| {
            async move {
                let idxs = task_ids
                    .iter()
                    .map(|id| o.task_idx(id))
                    .collect::<anyhow::Result<Vec<_>>>()?;
                o.process_tasks(&idxs);
                Ok(())
            }
            .boxed_local()
        })
    }

    #[napi]
    pub fn resolve_cached_tasks<'env>(
        &self,
        env: &'env Env,
        do_not_skip_cache: bool,
        task_ids: Vec<String>,
        group_id: u32,
    ) -> Result<PromiseRaw<'env, Vec<NativeTaskResult>>> {
        self.run_job(env, move |o| {
            async move {
                let idxs = task_ids
                    .iter()
                    .map(|id| o.task_idx(id))
                    .collect::<anyhow::Result<Vec<_>>>()?;
                let results = o
                    .resolve_cached_tasks(do_not_skip_cache, &idxs, group_id as usize)
                    .await?;
                Ok(results.into_iter().map(to_native_result).collect())
            }
            .boxed_local()
        })
    }

    #[napi]
    pub fn run_task_directly<'env>(
        &self,
        env: &'env Env,
        do_not_skip_cache: bool,
        task_id: String,
        group_id: u32,
    ) -> Result<PromiseRaw<'env, NativeTaskResult>> {
        self.run_job(env, move |o| {
            async move {
                let idx = o.task_idx(&task_id)?;
                let is_last_task = o.is_last_task();
                let result = o
                    .run_task_directly(do_not_skip_cache, idx, group_id as usize, is_last_task)
                    .await?;
                Ok(to_native_result(result))
            }
            .boxed_local()
        })
    }

    /// The next batch the schedule holds, if any
    #[napi]
    pub fn next_batch(&self) -> Result<Option<NativeScheduledBatch>> {
        self.run_job_blocking(|o| o.next_batch().map(|b| o.to_native_batch(&b)))
    }

    #[napi]
    pub fn apply_from_cache_or_run_batch<'env>(
        &self,
        env: &'env Env,
        do_not_skip_cache: bool,
        batch: NativeScheduledBatch,
        group_id: u32,
    ) -> Result<PromiseRaw<'env, Vec<NativeTaskResult>>> {
        self.run_job(env, move |o| {
            async move {
                let batch = to_batch_graph(&o, batch)?;
                let results = o
                    .apply_from_cache_or_run_batch(do_not_skip_cache, batch, group_id as usize)
                    .await?;
                Ok(results.into_iter().map(to_native_result).collect())
            }
            .boxed_local()
        })
    }

    /// Resolves once the task started, or with why it did not
    #[napi]
    pub fn start_continuous_task<'env>(
        &self,
        env: &'env Env,
        task_id: String,
        group_id: u32,
    ) -> Result<PromiseRaw<'env, NativeStartOutcome>> {
        self.run_job(env, move |o| {
            async move {
                let idx = o.task_idx(&task_id)?;
                Ok(
                    match o
                        .start_continuous_task(idx, group_id as usize, true)
                        .await?
                    {
                        StartOutcome::Started => NativeStartOutcome {
                            started: true,
                            shared: false,
                            terminal_output: String::new(),
                        },
                        StartOutcome::Shared => NativeStartOutcome {
                            started: true,
                            shared: true,
                            terminal_output: String::new(),
                        },
                        StartOutcome::Noop(terminal_output) => NativeStartOutcome {
                            started: false,
                            shared: false,
                            terminal_output,
                        },
                    },
                )
            }
            .boxed_local()
        })
    }

    /// A JS handle's `kill`, for a continuous task this thread runs or watches
    #[napi]
    pub fn kill_continuous_task<'env>(
        &self,
        env: &'env Env,
        task_id: String,
        signal: Option<Either<String, i32>>,
    ) -> Result<PromiseRaw<'env, ()>> {
        self.run_job(env, move |o| {
            async move {
                let idx = o.task_idx(&task_id)?;
                o.kill_continuous_task(idx, signal.as_ref()).await;
                Ok(())
            }
            .boxed_local()
        })
    }

    /// Whether a JS handle's task sends its output to `continuousOutput`;
    /// blocking, so a subscribe misses nothing printed after it
    #[napi]
    pub fn watch_continuous_output(&self, task_id: String, watch: bool) -> Result<()> {
        self.run_job_blocking(move |o| {
            if let Ok(idx) = o.task_idx(&task_id) {
                o.want_continuous_output(idx, watch);
            }
        })
    }

    /// Resolves once the exit of a continuous task this thread started or
    /// watches is handled, and no command it left runs
    #[napi]
    pub fn continuous_task_exit_handled<'env>(
        &self,
        env: &'env Env,
        task_id: String,
    ) -> Result<PromiseRaw<'env, ()>> {
        self.run_job(env, move |o| {
            async move {
                let idx = o.task_idx(&task_id)?;
                o.continuous_task_exit_handled(idx).await;
                Ok(())
            }
            .boxed_local()
        })
    }

    /// A continuous task's process exited; resolves once that is handled,
    /// with why it failed its check
    #[napi]
    pub fn continuous_task_exited<'env>(
        &self,
        env: &'env Env,
        task_id: String,
        code: i32,
    ) -> Result<PromiseRaw<'env, Option<String>>> {
        self.run_job(env, move |o| {
            async move {
                let idx = o.task_idx(&task_id)?;
                o.handle_continuous_task_exit(idx, code).await?;
                Ok(o.readiness_failure_reason(idx))
            }
            .boxed_local()
        })
    }

    #[napi]
    pub fn readiness_verdict<'env>(
        &self,
        env: &'env Env,
        task_id: String,
        verdict: NativeProbeVerdict,
    ) -> Result<PromiseRaw<'env, ()>> {
        self.run_job(env, move |o| {
            async move {
                let idx = o.task_idx(&task_id)?;
                let verdict = if verdict.ready {
                    ProbeVerdict::Ready { url: verdict.url }
                } else {
                    ProbeVerdict::Failed {
                        message: verdict.message.unwrap_or_default(),
                        not_ready: verdict.not_ready.unwrap_or(false),
                    }
                };
                o.readiness_verdict(idx, verdict).await
            }
            .boxed_local()
        })
    }

    /// Kills the children this orchestrator spawned, for a process exit hook
    #[napi]
    pub fn kill_spawned_processes(&self) {
        kill_live_pids(&self.live_pids);
    }

    /// Ends the orchestrator thread; calls still in flight are cancelled and reject
    #[napi]
    pub fn dispose(&mut self) {
        self.jobs = None;
    }
}

/// `PseudoTerminal.isSupported()` and `NX_NATIVE_COMMAND_RUNNER`, read on the
/// JS thread, which may still write the env
fn pty_supported() -> bool {
    use std::io::IsTerminal;
    let env_is = |name: &str, value: &str| std::env::var(name).is_ok_and(|v| v == value);
    (!cfg!(windows) || env_is("NX_WINDOWS_PTY_SUPPORT", "true"))
        && std::io::stdout().is_terminal()
        && !env_is("NX_NATIVE_COMMAND_RUNNER", "false")
}
