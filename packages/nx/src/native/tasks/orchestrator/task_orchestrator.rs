//! The native task orchestrator as the JS thread holds it: it makes the
//! orchestrator's thread and queues work there

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use futures::FutureExt;
use futures::future::LocalBoxFuture;
use nx_child_process::node_fork;
use nx_js_value::JsValue;
use tokio::runtime::Handle;
use tokio::sync::mpsc::{self, WeakUnboundedSender};

use super::host::{Host, TaskResult};
use super::jobs::{Job, Queued, queue_job, queue_job_blocking, serve_jobs};
use super::launcher::readiness::ready_when;
use super::life_cycle::{HostLifeCycle, LifeCycle};
use super::options::*;
use super::output::settings::log_grouping_enabled;
use super::output::tui_summary::SummaryStatuses;
use super::task_reads::{self, TaskReads};
use super::{
    BatchGraph, JsHandle, LivePids, OnRuntime, Orchestrator, OrchestratorConfig, OutputsDaemon,
    ProcessEnv, RemoteCache, RemoteCacheSource, RunningTasksTable, StartOutcome, kill_live_pids,
};
use crate::cache::cache::NxCache;
use crate::cache::http_remote_cache::HttpRemoteCache;
use crate::daemon::client::DaemonClient;
use crate::db::connection::NxDbConnection;
use crate::metrics::collector::process_metrics;
use crate::project_graph::hashing::HashingProjectGraph;
use crate::pseudo_terminal::process_killer::ProcessSignal;
use crate::tasks::details::TaskDetails;
use crate::tasks::graph::{IndexedTaskGraph, PerTask};
use crate::tasks::hashing::hash_planner::HashPlanner;
use crate::tasks::hashing::task_hasher::TaskHasher;
use crate::tasks::hashing::task_hashing::{DaemonHasher, NativeHasher, TaskHashing};
use crate::tasks::life_cycles::{CommandEnd, LifeCycleSet, PerformanceEnv, PerformanceSummary};
use crate::tasks::running_tasks_service::RunningTasksService;
use crate::tasks::task_history::NxTaskHistory;
use crate::tasks::task_invocation_tracker::TaskInvocationTracker;
use crate::tasks::task_status::TaskStatus;
use crate::tasks::types::{Task, TaskGraph};
use crate::terminal;
use crate::tui::lifecycle::{AppLifeCycle, PerformanceSummaryPayload};
use crate::ultracache::UltracacheConfigurations;
use crate::utils::socket_path::forked_process_socket_path;

/// The connection `getDbConnection` gives JS
fn db_connection(
    directory: PathBuf,
    db_name: Option<String>,
) -> anyhow::Result<Arc<Mutex<NxDbConnection>>> {
    crate::db::shared_db_connection(directory, db_name)
}

/// `getInvocationAncestorPids`
fn invocation_ancestor_pids() -> Vec<u32> {
    std::env::var("NX_INVOCATION_ANCESTOR_PIDS")
        .unwrap_or_default()
        .split(',')
        .filter_map(|pid| pid.trim().parse().ok())
        .filter(|&pid| pid > 0)
        .collect()
}

/// What `run()` resolves to
pub struct RunResult {
    pub statuses: Vec<(String, TaskStatus)>,
    /// Milliseconds since the loops started and since they finished, on a
    /// monotonic clock, for JS's `task-execution` measure
    pub execution: Option<(f64, f64)>,
    /// What the Rust life cycles' `endCommand` left for JS
    pub command_end: Option<CommandEnd>,
}

/// What hashes the tasks no custom hasher does
pub enum Hashing<'a> {
    /// The in-process hasher
    InProcess {
        hasher: &'a TaskHasher,
        planner: &'a HashPlanner,
        /// The run's, which the hasher plans from
        ultracache_configurations: Option<&'a UltracacheConfigurations>,
    },
    /// The run's daemon client
    Daemon(DaemonHashing),
}

/// What of `task_io` something on the JS thread hears
pub struct TaskIoSubscribers {
    pub pids: bool,
    pub inputs: bool,
}

pub struct TaskOrchestrator {
    jobs: Option<mpsc::UnboundedSender<Job>>,
    /// For the JS thread's own reads and releases of the checkout's rows
    running_tasks: RunningTasksService,
    /// The run's continuous tasks, whose rows a signal releases
    continuous_ids: Vec<String>,
    live_pids: LivePids,
    life_cycles: LifeCycleSet,
    terminal: Option<terminal::Owner>,
    /// Batches `nextBatch` handed out, until JS runs them
    batches: RefCell<HashMap<String, BatchGraph>>,
    tui: Option<AppLifeCycle>,
}

impl TaskOrchestrator {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        // `nativeTaskGraph` of the full task graph, where hashing or readiness
        // reads it, else of the run's
        full_graph: &TaskGraph,
        project_graph: Arc<HashingProjectGraph>,
        statics: Vec<TaskStaticOptions>,
        options: OrchestratorOptions,
        hashing: Option<Hashing<'_>>,
        // The daemon, where it is on: it checks and records outputs
        daemon: Option<DaemonClient>,
        // A multi-thread runtime that outlives the run, for the daemon and the
        // remote cache
        runtime: Handle,
        host: impl Host + Send + 'static,
        subscribers: TaskIoSubscribers,
        summary: Option<SummaryStatuses>,
        // Called once the TUI has closed
        tui_done: Option<Box<dyn Fn() + Send + Sync>>,
    ) -> anyhow::Result<Self> {
        let cwd = std::env::current_dir()?;
        // The checkout's own, as `getLocalDbConnection`, and the shared one, as `getDbConnection`
        let db = db_connection(
            options.workspace_data_directory.into(),
            Some(options.local_db_name),
        )?;
        let js_running_tasks = RunningTasksService::new(&db)?;
        let history_db = db_connection(options.shared_workspace_data_directory.into(), None)?;
        let profile_file = std::env::var("NX_PROFILE")
            .ok()
            .filter(|p| !p.is_empty())
            .map(|p| cwd.join(p));
        let verbose = std::env::var("NX_VERBOSE_LOGGING").as_deref() == Ok("true");
        // `readPerfLoggingMode().enabled`
        let timings = std::env::var("NX_PERF_LOGGING")
            .is_ok_and(|v| !matches!(v.as_str(), "" | "false" | "0"));
        let life_cycles = LifeCycleSet::new(
            options.life_cycles,
            Path::new(&options.cache_directory).join("run.json"),
            verbose,
            timings,
            profile_file,
            Some(&history_db),
        );
        let graph = run_graph(full_graph, options.run_tasks, options.hashes)?;
        let tui_graph = options.tui.is_some().then(|| graph.clone());
        let graph = Arc::new(IndexedTaskGraph::new(graph)?);
        let continuous_ids = graph
            .tasks()
            .filter(|t| t.is_continuous())
            .map(|t| t.id.clone())
            .collect();
        if statics.len() != graph.len() {
            anyhow::bail!("Task statics are not aligned with the task graph");
        }
        let schemas: Vec<Option<Arc<JsValue>>> = options
            .executor_schemas
            .iter()
            .map(|schema| serde_json::from_str(schema).ok().map(Arc::new))
            .collect();
        let run = options.options;
        // `printsTaskOutput` and `printsFullTaskOutput`
        let prints_task_output = options.output_style != "summary";
        let prints_full_task_output = prints_task_output
            && (run.verbose == Some(true) || options.output_style != "static-failures-only");
        let tui_enabled = std::env::var("NX_TUI").as_deref() == Ok("true");
        let native_command_runner =
            std::env::var("NX_NATIVE_COMMAND_RUNNER").as_deref() != Ok("false");
        let streams = Streams {
            static_style: matches!(
                options.specified_output_style.as_deref(),
                Some("static" | "static-failures-only")
            ),
            prints_task_output,
            tui_enabled,
            env: std::env::var("NX_STREAM_OUTPUT").ok(),
            initiating_project: options.initiating_project.as_deref(),
        };
        let root = PathBuf::from(&options.workspace_root);
        let inputs_of = |task: &Task, reads: &TaskReads, schema: Option<u32>| {
            let json = || reads.ready_when_inputs(schema, &cwd, &root);
            inputs_of(&project_graph, &schemas, task, json)
        };
        let producer_ready_whens = options
            .producer_statics
            .into_iter()
            .filter_map(|(id, p)| {
                let task = full_graph.tasks.get(&id)?;
                let reads = TaskReads::new(&project_graph, task, p.overrides.as_deref());
                let (has_config, inputs) = inputs_of(task, &reads, p.schema);
                let ready_when = super::ProducerReadyWhen {
                    has_config,
                    inputs,
                    error: p.batch_info_error,
                };
                Some((id, ready_when))
            })
            .collect();
        let statics: PerTask<super::TaskStatic> = statics
            .into_iter()
            .zip(graph.tasks())
            .map(|(s, task)| {
                let reads = TaskReads::new(&project_graph, task, s.overrides.as_deref());
                let (has_ready_when_config, ready_when) = inputs_of(task, &reads, s.schema);
                let schema = s.schema.and_then(|i| schemas.get(i as usize)?.as_deref());
                let direct_output = task_reads::direct_output(
                    native_command_runner,
                    logs_ready(&project_graph, task),
                    tui_enabled,
                    schema,
                    streams.env.as_deref() == Some("true"),
                );
                super::TaskStatic {
                    ready_when,
                    batch_info: match s.batch_info_error {
                        Some(e) => Err(e),
                        None => Ok((s.has_batch_implementation, s.prefer_batch)),
                    },
                    has_ready_when_config,
                    overrides_hash: s.overrides_hash,
                    command_hash: s.command_hash,
                    env_owner_target: project_graph
                        .env_owner_target(task)
                        .map(|(target, non_atomized)| (target, Some(non_atomized))),
                    stream_output: streams.of(task, reads.watch()),
                    run_commands_options: reads.run_commands_options(),
                    fork_message: reads.fork_message(verbose),
                    direct_output,
                }
            })
            .collect();
        // A forked executor's parent registers its processes and hears its pids
        let forked_executor =
            std::env::var_os("NX_FORKED_TASK_EXECUTOR").is_some_and(|v| !v.is_empty());
        let initiating_tasks: HashSet<String> =
            options.initiating_task_ids.iter().cloned().collect();
        let tui_initiating_task_ids = options.initiating_task_ids.clone();
        let initiating_task_ids = graph.expand_through_noop(options.initiating_task_ids, |t| {
            project_graph.executor_name(t) == Ok(Some("nx:noop"))
        });
        let readiness = Readiness::of(&graph, full_graph, &project_graph);
        let tui = options.tui.zip(tui_graph).map(|(tui, tui_graph)| {
            super::tui::create(
                tui,
                tui_graph,
                tui_initiating_task_ids,
                options.initiating_project.is_some(),
                readiness.probed_producers.clone(),
                options.workspace_root.clone(),
            )
            .with_summary(summary.clone())
        });
        let ready_signal_socket = graph
            .tasks()
            .any(|t| ready_when::may_report_ready_url(readiness.ready_when(t).as_ref()))
            .then(|| {
                static READY_SOCKETS: AtomicUsize = AtomicUsize::new(0);
                let n = READY_SOCKETS.fetch_add(1, Ordering::Relaxed);
                // `readySignalSocketPath`
                forked_process_socket_path(
                    &options.workspace_root,
                    format!("{}-ready-{n}", std::process::id()),
                )
            });
        // `process.env` writes reach the process's env
        let process_env = ProcessEnv(Arc::new(
            std::env::vars_os()
                .map(|(k, v)| (k.to_string_lossy().into(), v.to_string_lossy().into()))
                .collect(),
        ));
        let batch_mode = std::env::var("NX_BATCH_MODE").ok();
        let batch_worker = statics
            .iter()
            .any(|s| {
                matches!(s.batch_info, Ok((true, prefer))
                    if may_batch(run.batch, batch_mode.as_deref(), prefer))
            })
            .then(|| super::BatchWorker {
                argv: node_fork::through_relay(options.batch_worker_argv, &options.fork_relay),
                env: super::batch_env(
                    &process_env,
                    &options.workspace_root,
                    run.skip_nx_cache == Some(true),
                ),
            });
        colored::control::set_override(options.color_supported);
        let command_format = match options.command_format.as_deref() {
            Some([before, after]) => Some((before.clone(), after.clone())),
            _ => None,
        };
        super::output::set_output_names(super::output::OutputNames {
            cli_name: options.cli_name.clone(),
            command: command_format,
        });
        let config = OrchestratorConfig {
            task_processes: (!forked_executor).then(|| process_metrics().task_process_registrar()),
            notify_task_pids: !forked_executor && subscribers.pids,
            parallel: run.parallel,
            bail: options.bail,
            do_not_skip_cache: run.skip_nx_cache != Some(true),
            capture_stderr: run.capture_stderr == Some(true),
            tui_enabled,
            ci: crate::utils::ci::is_ci(),
            prints_task_output,
            prints_full_task_output,
            // `shouldGroupBatchOutput()`
            group_batch_output: log_grouping_enabled()
                && std::env::var("NX_STREAM_OUTPUT").as_deref() != Ok("true"),
            pty_supported: pty_supported(),
            color_supported: options.color_supported,
            workspace_root: options.workspace_root.into(),
            exec_path: options.exec_path,
            fork_argv: node_fork::through_relay(options.fork_argv, &options.fork_relay),
            fork_cwd: cwd.to_string_lossy().into_owned(),
            batch_worker,
            process_env,
            collect_task_inputs: subscribers.inputs,
            cache_failures: std::env::var("NX_CACHE_FAILURES").as_deref() == Ok("true"),
            batch_option: run.batch,
            initiating_task_ids,
            initiating_tasks,
            // JS tests it for truth
            initiating_project: options.initiating_project.filter(|p| !p.is_empty()),
            ready_signal_socket,
            hashing_deferred_task_ids: options
                .hashing_deferred_task_ids
                .into_iter()
                .collect::<HashSet<_>>(),
            probed_producers: readiness.probed_producers,
            ready_producers: readiness.ready_producers,
            producer_ready_whens,
            waited_producers: readiness.waited_producers,
            ready_url_producers: readiness.ready_url_producers,
            live_pids: LivePids::default(),
            tui: tui.clone(),
        };
        let live_pids = Arc::clone(&config.live_pids);
        let max_cache_size = crate::cache::cache::resolve_max_cache_size(
            options.nx_json.max_cache_size.as_ref(),
            &options.cache_directory,
        )
        .map_err(anyhow::Error::msg)?;
        let cache = Arc::new(NxCache::new(
            config.workspace_root.clone(),
            options.cache_directory.into(),
            Arc::clone(&history_db),
            None,
            Some(max_cache_size),
        )?);
        let details = TaskDetails::new(&history_db)?;
        let task_history = NxTaskHistory::new(&history_db)?;
        let hashing: Option<Arc<dyn TaskHashing>> = match (hashing, &daemon) {
            (
                Some(Hashing::InProcess {
                    hasher,
                    planner,
                    ultracache_configurations,
                }),
                _,
            ) => Some(Arc::new(NativeHasher {
                hasher: hasher.clone(),
                planner: planner.clone(),
                graph: full_graph.clone(),
                cwd: cwd.to_string_lossy().into_owned(),
                ultracache_configurations: ultracache_configurations
                    .map(UltracacheConfigurations::reopened),
                custom_hasher_task_ids: options.custom_hasher_task_ids.unwrap_or_default(),
                details,
            })),
            (Some(Hashing::Daemon(request)), Some(daemon)) => Some(Arc::new(DaemonHasher {
                client: daemon.clone(),
                runtime: runtime.clone(),
                runner_options: request.runner_options,
                task_graph: request.task_graph,
                cwd: cwd.to_string_lossy().into_owned(),
                ultracache_configurations_version: request.ultracache_configurations_version,
                details,
            })),
            _ => None,
        };
        let invocation_ancestor_pids = invocation_ancestor_pids();
        // `getInvocationRootPid`
        let invocation_root_pid = invocation_ancestor_pids
            .first()
            .copied()
            .unwrap_or_else(std::process::id);

        let (jobs_tx, jobs_rx) = mpsc::unbounded_channel::<Job>();
        // Weak, so the TUI does not keep the orchestrator's thread alive
        if let Some(tui) = &config.tui {
            let jobs = jobs_tx.downgrade();
            tui.register_forced_shutdown_callback(Arc::new(move || {
                let Some(jobs) = jobs.upgrade() else {
                    return;
                };
                let stop: Job = Box::new(|o| {
                    async move {
                        if o.request_stop()
                            && let Err(e) = o.cleanup().await
                        {
                            tracing::warn!("Stopping the run failed\n\n{e:#}");
                        }
                    }
                    .boxed_local()
                });
                let _ = jobs.send(stop);
            }));
            tui.init(Arc::new(move || {
                if let Some(done) = &tui_done {
                    done();
                }
            }))
            .map_err(|e| anyhow::anyhow!("{e}"))?;
        }
        let terminal = terminal::Owner::new(config.tui.is_some());
        let rust_life_cycles = life_cycles.clone();
        // As `getCache` calls it
        super::db_cache_enabled(config.color_supported, config.tui.is_some());
        std::thread::Builder::new()
            .name("nx-task-orchestrator".into())
            .spawn(move || {
                let own_runtime = tokio::runtime::Builder::new_current_thread()
                    .enable_time()
                    .enable_io()
                    .build()
                    .expect("the task orchestrator runtime");
                let local = tokio::task::LocalSet::new();
                local.block_on(&own_runtime, async move {
                    let tracker = TaskInvocationTracker::new(
                        &db,
                        invocation_root_pid,
                        invocation_ancestor_pids,
                    )
                    .ok();
                    let running_tasks = RunningTasksService::new(&db).ok().map(|running_tasks| {
                        Box::new(RefCell::new(running_tasks)) as Box<dyn RunningTasksTable>
                    });
                    let host: Rc<dyn Host> = Rc::new(host);
                    let outputs_daemon = daemon.map(|inner| {
                        Rc::new(OnRuntime {
                            inner,
                            runtime: runtime.clone(),
                        }) as Rc<dyn OutputsDaemon>
                    });
                    let mut members: Vec<Box<dyn LifeCycle>> = vec![];
                    if let Some(app) = config.tui.clone() {
                        members.push(Box::new(super::tui::TuiLifeCycle {
                            app,
                            host: Rc::clone(&host),
                        }));
                    }
                    members.push(Box::new(HostLifeCycle(Rc::clone(&host))));
                    members.push(Box::new(rust_life_cycles));
                    let orchestrator = Orchestrator::new(
                        host,
                        graph,
                        config,
                        project_graph,
                        statics,
                        tracker,
                        running_tasks,
                        task_history,
                        cache,
                        Some(Box::new(move || {
                            Rc::new(OnRuntime {
                                inner: Arc::new(HttpRemoteCache::new()),
                                runtime: runtime.clone(),
                            }) as Rc<dyn RemoteCache>
                        }) as RemoteCacheSource),
                        hashing,
                        outputs_daemon,
                        members,
                    );
                    serve_jobs(orchestrator, jobs_rx).await;
                });
            })?;

        Ok(Self {
            jobs: Some(jobs_tx),
            running_tasks: js_running_tasks,
            continuous_ids,
            live_pids,
            life_cycles,
            terminal: Some(terminal),
            batches: RefCell::default(),
            tui,
        })
    }

    /// Nx Cloud's latest message, for the TUI to show
    pub fn set_cloud_message(&self, message: String) {
        if let Some(tui) = &self.tui {
            tui.set_cloud_message(message);
        }
    }

    /// Starts and ends the TUI's command, for a run that failed before it started one
    pub fn end_tui(&self, thread_count: u32, summary: Option<PerformanceSummaryPayload>) {
        if let Some(tui) = &self.tui {
            tui.start_command(Some(thread_count));
            tui.end_command(summary);
        }
    }

    /// Queues the job now, on the JS thread, so jobs run in the order JS
    /// calls them; the future resolves with its result
    fn run_job<T: Send + 'static>(
        &self,
        f: impl FnOnce(Rc<Orchestrator>) -> LocalBoxFuture<'static, anyhow::Result<T>> + Send + 'static,
    ) -> Queued<T> {
        queue_job(self.jobs.as_ref(), f)
    }

    pub fn init(&self) -> Queued<()> {
        self.run_job(|o| async move { o.init().await }.boxed_local())
    }

    /// `run()` between JS's `startCommand` and `endCommand`, after which the
    /// Rust life cycles end
    pub fn run(&self) -> Queued<RunResult> {
        self.run_job(move |o| {
            async move {
                let command_end = o.run().await?;
                Ok(RunResult {
                    statuses: o.completed_tasks(),
                    execution: o.execution_times(),
                    command_end,
                })
            }
            .boxed_local()
        })
    }

    /// `PerformanceAnalysis.summary()` from the Rust life cycles
    pub fn performance_summary(&self, env: PerformanceEnv) -> Option<PerformanceSummary> {
        self.life_cycles.performance_summary(&env)
    }

    /// Stops the run; resolves once cleanup has run
    pub fn stop(&self) -> Queued<()> {
        self.run_job(|o| {
            async move {
                if o.request_stop() {
                    o.cleanup().await?;
                }
                Ok(())
            }
            .boxed_local()
        })
    }

    pub fn process_tasks(&self, task_ids: Vec<String>) -> Queued<()> {
        self.run_job(move |o| {
            async move {
                let idxs = task_ids
                    .iter()
                    .map(|id| o.task_idx(id))
                    .collect::<anyhow::Result<Vec<_>>>()?;
                o.processor.process_tasks(&idxs);
                Ok(())
            }
            .boxed_local()
        })
    }

    pub fn resolve_cached_tasks(
        &self,
        do_not_skip_cache: bool,
        task_ids: Vec<String>,
        group_id: u32,
    ) -> Queued<Vec<TaskResult>> {
        self.run_job(move |o| {
            async move {
                let idxs = task_ids
                    .iter()
                    .map(|id| o.task_idx(id))
                    .collect::<anyhow::Result<Vec<_>>>()?;
                o.resolve_cached_tasks(do_not_skip_cache, &idxs, group_id as usize)
                    .await
            }
            .boxed_local()
        })
    }

    pub fn run_task_directly(
        &self,
        do_not_skip_cache: bool,
        task_id: String,
        group_id: u32,
    ) -> Queued<TaskResult> {
        self.run_job(move |o| {
            async move {
                let idx = o.task_idx(&task_id)?;
                let is_last_task = o.is_last_task();
                o.run_task_directly(do_not_skip_cache, idx, group_id as usize, is_last_task)
                    .await
            }
            .boxed_local()
        })
    }

    /// The next batch the schedule holds, if any
    pub fn next_batch(&self) -> anyhow::Result<Option<ScheduledBatch>> {
        let next = queue_job_blocking(self.jobs.as_ref(), |o| {
            o.next_batch().map(|b| {
                let scheduled = scheduled_batch(&o, &b);
                (b, scheduled)
            })
        })?;
        let Some((batch, scheduled)) = next else {
            return Ok(None);
        };
        self.batches.borrow_mut().insert(batch.id.clone(), batch);
        Ok(Some(scheduled))
    }

    pub fn apply_from_cache_or_run_batch(
        &self,
        do_not_skip_cache: bool,
        batch_id: String,
        group_id: u32,
    ) -> Queued<Vec<TaskResult>> {
        let batch = self.batches.borrow_mut().remove(&batch_id);
        self.run_job(move |o| {
            async move {
                let batch =
                    batch.ok_or_else(|| anyhow::anyhow!("No batch {batch_id} was handed out"))?;
                o.apply_from_cache_or_run_batch(do_not_skip_cache, batch, group_id as usize)
                    .await
            }
            .boxed_local()
        })
    }

    /// The run's continuous task, to start, watch and kill
    pub fn continuous_task(&self, task_id: String) -> ContinuousTask {
        ContinuousTask {
            task_id,
            jobs: self.jobs.as_ref().map(mpsc::UnboundedSender::downgrade),
        }
    }

    /// Removes this process's claims on the run's continuous tasks' rows
    pub fn release_continuous_rows(&self) -> anyhow::Result<()> {
        for id in &self.continuous_ids {
            self.running_tasks.remove_running_task(id.clone())?;
        }
        Ok(())
    }

    /// Kills the children this orchestrator spawned, for a process exit hook
    pub fn kill_spawned_processes(&self) {
        kill_live_pids(&self.live_pids, false);
    }

    /// Kills the forks and batch workers still running, as JS's `dispose`
    /// does, and ends the orchestrator thread once no shared task is watched
    /// and no child is read; calls still in flight then are cancelled and reject
    pub fn dispose(&mut self) {
        kill_live_pids(&self.live_pids, true);
        let mut left = LEFT_RUNNING.lock().unwrap();
        left.retain(|live| !live.lock().unwrap().is_empty());
        left.push(Arc::clone(&self.live_pids));
        drop(left);
        self.jobs = None;
        self.terminal = None;
    }
}

/// A continuous task on the orchestrator thread. Weak, so one JS keeps does
/// not keep that thread alive.
#[derive(Clone)]
pub struct ContinuousTask {
    task_id: String,
    jobs: Option<WeakUnboundedSender<Job>>,
}

/// Keeps the orchestrator thread serving jobs until it is dropped
pub struct JobsOpen(#[allow(dead_code)] mpsc::UnboundedSender<Job>);

impl ContinuousTask {
    fn jobs(&self) -> Option<mpsc::UnboundedSender<Job>> {
        self.jobs.as_ref().and_then(WeakUnboundedSender::upgrade)
    }

    pub fn keep_jobs_open(&self) -> Option<JobsOpen> {
        self.jobs().map(JobsOpen)
    }

    /// Resolves once it started, or did not; `js_handle` hears its output and exit
    pub fn start(
        &self,
        group_id: u32,
        js_handle: impl JsHandle + Send + 'static,
    ) -> Queued<StartOutcome> {
        let id = self.task_id.clone();
        queue_job(self.jobs().as_ref(), move |o| {
            async move {
                let idx = o.task_idx(&id)?;
                o.start_continuous_task(idx, group_id as usize, Some(Rc::new(js_handle)))
                    .await
            }
            .boxed_local()
        })
    }

    /// Resolves once the exit of a continuous task this thread started or
    /// watches is handled, and no command it left runs
    pub fn exit_handled(&self) -> Queued<()> {
        let id = self.task_id.clone();
        queue_job(self.jobs().as_ref(), move |o| {
            async move {
                let idx = o.task_idx(&id)?;
                o.continuous_task_exit_handled(idx).await;
                Ok(())
            }
            .boxed_local()
        })
    }

    pub fn kill(&self, signal: Option<ProcessSignal>) -> Queued<()> {
        let id = self.task_id.clone();
        queue_job(self.jobs().as_ref(), move |o| {
            async move {
                let idx = o.task_idx(&id)?;
                o.kill_continuous_task(idx, signal.as_ref()).await;
                Ok(())
            }
            .boxed_local()
        })
    }

    /// Tells the orchestrator thread whether the handle reads its task's
    /// output; blocking, so a subscribe misses nothing printed after it
    pub fn want_output(&self, watch: bool) {
        let id = self.task_id.clone();
        // Disposed: the task was killed and its output is gone
        let _ = queue_job_blocking(self.jobs().as_ref(), move |o| {
            if let Ok(idx) = o.task_idx(&id) {
                o.want_continuous_output(idx, watch);
            }
        });
    }
}

/// The children disposed orchestrators left running, such as a server a
/// `readyWhen` left, which nx kills as it exits, as run-commands does its own
static LEFT_RUNNING: Mutex<Vec<LivePids>> = Mutex::new(Vec::new());

pub fn kill_processes_left_running() {
    for live in LEFT_RUNNING.lock().unwrap().iter() {
        kill_live_pids(live, false);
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

fn scheduled_batch(o: &Orchestrator, batch: &BatchGraph) -> ScheduledBatch {
    let by_task = |edges: &[Vec<_>]| {
        let ids = batch.tasks.iter().map(|&i| o.id(i));
        ids.zip(edges.iter().cloned()).collect()
    };
    ScheduledBatch {
        id: batch.id.clone(),
        executor_name: batch.executor_name.clone(),
        dependencies: by_task(&batch.dependencies),
        continuous_dependencies: by_task(&batch.continuous_dependencies),
        roots: batch.roots.iter().map(|&i| o.id(i)).collect(),
    }
}
