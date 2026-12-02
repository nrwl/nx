use std::collections::{HashMap, HashSet};
use std::rc::Rc;
use std::sync::{Arc, Mutex};

use futures::FutureExt;
use futures::future::LocalBoxFuture;
use napi::bindgen_prelude::*;
use napi::threadsafe_function::ThreadsafeFunction;
use serde_json::Value;
use tokio::sync::{mpsc, oneshot};

use crate::native::db::connection::NxDbConnection;
use crate::native::tasks::task_invocation_tracker::TaskInvocationTracker;

use super::core::{BatchGraph, Orchestrator, OrchestratorConfig, TaskStatic};
use super::graph::{IndexedTaskGraph, OrchestratorTaskGraph};
use super::host::{Host, TaskResult};
use super::schedule_napi::NativeScheduledBatch;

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
            let promise = self
                .0
                .call_async(HostCall {
                    kind: kind.to_string(),
                    payload,
                })
                .await
                .map_err(|e| anyhow::anyhow!("{}", e.reason))?;
            promise.await.map_err(|e| anyhow::anyhow!("{}", e.reason))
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
}

#[napi(object)]
pub struct NativeOrchestratorOptions {
    pub parallel: u32,
    pub bail: bool,
    pub do_not_skip_cache: bool,
    pub tui_enabled: bool,
    pub cache_failures: bool,
    pub uses_db_cache: bool,
    pub batch: Option<bool>,
    pub initiating_task_ids: Vec<String>,
    pub hashing_deferred_task_ids: Vec<String>,
    pub probed_producers: HashMap<String, Vec<String>>,
    /// Absent under WASM, where invocations are not tracked
    pub invocation_root_pid: Option<u32>,
    pub invocation_ancestor_pids: Vec<u32>,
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
}

impl NativeTaskOrchestrator {
    async fn run_job<T: Send + 'static>(
        &self,
        f: impl FnOnce(Rc<Orchestrator>) -> LocalBoxFuture<'static, anyhow::Result<T>> + Send + 'static,
    ) -> Result<T> {
        let (tx, rx) = oneshot::channel();
        let job: Job = Box::new(move |o| {
            async move {
                let _ = tx.send(f(o).await);
            }
            .boxed_local()
        });
        self.jobs
            .as_ref()
            .ok_or_else(|| Error::from_reason("The task orchestrator was disposed"))?
            .send(job)
            .map_err(|_| Error::from_reason("The task orchestrator has stopped"))?;
        rx.await
            .map_err(|_| Error::from_reason("The task orchestrator has stopped"))?
            .map_err(|e| Error::from_reason(format!("{:#}", e)))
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
    pub fn new(
        graph: OrchestratorTaskGraph,
        statics: Vec<NativeOrchestratorTaskStatic>,
        options: NativeOrchestratorOptions,
        #[napi(ts_arg_type = "ExternalObject<NxDbConnection> | null")] db: Option<
            &External<Arc<Mutex<NxDbConnection>>>,
        >,
        #[napi(ts_arg_type = "(call: HostCall) => Promise<any>")] host: HostFn,
    ) -> Result<Self> {
        let graph =
            Arc::new(IndexedTaskGraph::new(graph).map_err(|e| Error::from_reason(e.to_string()))?);
        if statics.len() != graph.len() {
            return Err(Error::from_reason(
                "Task statics are not aligned with the task graph",
            ));
        }
        let statics: Vec<TaskStatic> = statics
            .into_iter()
            .map(|s| TaskStatic {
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
            })
            .collect();
        let config = OrchestratorConfig {
            parallel: options.parallel as usize,
            bail: options.bail,
            do_not_skip_cache: options.do_not_skip_cache,
            tui_enabled: options.tui_enabled,
            cache_failures: options.cache_failures,
            uses_db_cache: options.uses_db_cache,
            batch_option: options.batch,
            initiating_task_ids: options.initiating_task_ids.into_iter().collect(),
            hashing_deferred_task_ids: options
                .hashing_deferred_task_ids
                .into_iter()
                .collect::<HashSet<_>>(),
            probed_producers: options.probed_producers,
        };
        let db = db.map(|db| Arc::clone(db));
        let tracker_ids = options
            .invocation_root_pid
            .map(|root| (root, options.invocation_ancestor_pids));

        let (jobs_tx, mut jobs_rx) = mpsc::unbounded_channel::<Job>();
        std::thread::Builder::new()
            .name("nx-task-orchestrator".into())
            .spawn(move || {
                let runtime = tokio::runtime::Builder::new_current_thread()
                    .enable_time()
                    .build()
                    .expect("the task orchestrator runtime");
                let local = tokio::task::LocalSet::new();
                local.block_on(&runtime, async move {
                    let tracker = match (db, tracker_ids) {
                        (Some(db), Some((root, ancestors))) => {
                            TaskInvocationTracker::new(&External::new(db), root, ancestors).ok()
                        }
                        _ => None,
                    };
                    let orchestrator = Orchestrator::new(
                        Rc::new(TsfnHost(host)),
                        graph,
                        config,
                        statics,
                        tracker,
                        None,
                    );
                    while let Some(job) = jobs_rx.recv().await {
                        tokio::task::spawn_local(job(Rc::clone(&orchestrator)));
                    }
                });
            })
            .map_err(|e| Error::from_reason(e.to_string()))?;

        Ok(Self {
            jobs: Some(jobs_tx),
        })
    }

    #[napi]
    pub async fn init(&self) -> Result<()> {
        self.run_job(|o| async move { o.init().await }.boxed_local())
            .await
    }

    /// `run()`: init, the loops until done or stopped, then cleanup
    #[napi]
    pub async fn run(&self, discrete: u32, continuous: u32) -> Result<Vec<NativeTaskStatusEntry>> {
        self.run_job(move |o| {
            async move {
                o.init().await?;
                let loops = o.run_loops(discrete as usize, continuous as usize);
                tokio::select! {
                    r = loops => r?,
                    _ = o.stopped() => {}
                }
                o.finish().await?;
                o.cleanup().await?;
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
        .await
    }

    /// Stops the run; resolves once cleanup has run
    #[napi]
    pub async fn stop(&self) -> Result<()> {
        self.run_job(|o| {
            async move {
                if o.request_stop() {
                    o.cleanup().await?;
                }
                Ok(())
            }
            .boxed_local()
        })
        .await
    }

    #[napi]
    pub async fn process_tasks(&self, task_ids: Vec<String>) -> Result<()> {
        self.run_job(move |o| {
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
        .await
    }

    #[napi]
    pub async fn resolve_cached_tasks(
        &self,
        do_not_skip_cache: bool,
        task_ids: Vec<String>,
        group_id: u32,
    ) -> Result<Vec<NativeTaskResult>> {
        self.run_job(move |o| {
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
        .await
    }

    #[napi]
    pub async fn run_task_directly(
        &self,
        do_not_skip_cache: bool,
        task_id: String,
        group_id: u32,
    ) -> Result<NativeTaskResult> {
        self.run_job(move |o| {
            async move {
                let idx = o.task_idx(&task_id)?;
                let result = o
                    .run_task_directly(do_not_skip_cache, idx, group_id as usize)
                    .await?;
                Ok(to_native_result(result))
            }
            .boxed_local()
        })
        .await
    }

    /// The next batch the schedule holds, if any
    #[napi]
    pub fn next_batch(&self) -> Result<Option<NativeScheduledBatch>> {
        self.run_job_blocking(|o| o.next_batch().map(|b| o.to_native_batch(&b)))
    }

    #[napi]
    pub async fn apply_from_cache_or_run_batch(
        &self,
        do_not_skip_cache: bool,
        batch: NativeScheduledBatch,
        group_id: u32,
    ) -> Result<Vec<NativeTaskResult>> {
        self.run_job(move |o| {
            async move {
                let batch = to_batch_graph(&o, batch)?;
                let results = o
                    .apply_from_cache_or_run_batch(do_not_skip_cache, batch, group_id as usize)
                    .await?;
                Ok(results.into_iter().map(to_native_result).collect())
            }
            .boxed_local()
        })
        .await
    }

    /// Ends the orchestrator thread once queued calls finish
    #[napi]
    pub fn dispose(&mut self) {
        self.jobs = None;
    }
}
