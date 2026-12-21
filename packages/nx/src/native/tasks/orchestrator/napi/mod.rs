use crate::native::metrics::collector::process_metrics;
use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::sync::{Arc, Mutex};

use futures::FutureExt;
use futures::future::LocalBoxFuture;
use indexmap::IndexMap;
use napi::bindgen_prelude::*;
use napi::threadsafe_function::ThreadsafeFunction;
use serde_json::Value;
use tokio::sync::{mpsc, oneshot};

use crate::native::cache::cache::NxCache;
use crate::native::cache::http_remote_cache::HttpRemoteCache;
use crate::native::daemon::error::DaemonClientError;
use crate::native::daemon::messages::UltracacheConfigurationVersion;
use crate::native::daemon::napi::{NativeDaemonClient, rejection as daemon_rejection};
use crate::native::db::connection::NxDbConnection;
use crate::native::ipc::value::DaemonValue;
use crate::native::project_graph::types::ProjectGraph;
use crate::native::tasks::details::TaskDetails;
use crate::native::tasks::hashing::hash_planner::HashPlanner;
use crate::native::tasks::hashing::task_hasher::TaskHasher;
use crate::native::tasks::task_invocation_tracker::TaskInvocationTracker;
use crate::native::tasks::task_io::{
    self, TaskInputInfo, TaskOutputsUpdate, TaskPidUpdate, ThreadedSubscribers,
    threaded_subscribers,
};
use crate::native::tasks::types::{Task, TaskGraph, TaskGraphEdge};
use crate::native::ultracache::UltracacheConfigurations;
use crate::native::utils::socket_path::forked_process_socket_path;
use std::sync::atomic::{AtomicUsize, Ordering};

use super::host::{Host, OrchestratorTaskResult, StatusUpdate};
use super::launcher::JsHandle;
use super::launcher::readiness::ready_when::{self, ReadyWhen, ReadyWhenConfig};
use super::life_cycle::{HostLifeCycle, LifeCycle};
use super::output::dynamic::{DynamicOutput, DynamicOutputOptions, DynamicTask};
use super::output::static_output::{TerminalOutput, TerminalOutputOptions, TerminalTask};
use super::output::tui_summary::{SummaryStatuses, TuiSummary, TuiSummaryOptions};
use super::output::{self, Entry};
use super::task_reads::{self, TaskReads};
use super::{
    BatchGraph, LivePids, Orchestrator, OrchestratorConfig, OutputsDaemon, ProcessEnv,
    ReadyWhenInputs, RemoteCache, RemoteCacheSource, RunningTasksTable, kill_live_pids,
};
use crate::native::tasks::graph::{IndexedTaskGraph, PerTask};
use crate::native::tasks::hashing::task_hashing::{DaemonHasher, NativeHasher, TaskHashing};
use crate::native::tasks::life_cycles::{
    CommandEnd, LifeCycleSet, LifeCyclesOptions, PerformanceEnv, PerformanceSummary,
};
use crate::native::tasks::running_tasks_service::RunningTasksService;
use crate::native::tasks::task_history::NxTaskHistory;
use crate::native::terminal;
use crate::native::tui::lifecycle::{AppLifeCycle, PerformanceSummaryPayload};
use nx_child_process::node_fork;
use nx_js_value::JsValue;

mod host;
mod options;
mod output_settings;
#[cfg(test)]
mod tests;
use host::*;
use options::*;
#[cfg(test)]
pub(super) use output_settings::build_output;
use output_settings::*;

/// The connection `getDbConnection` gives JS
fn db_connection(directory: PathBuf) -> Result<Arc<Mutex<NxDbConnection>>> {
    crate::native::db::shared_db_connection(directory, None)
        .map_err(|e| Error::from_reason(e.to_string()))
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

#[napi(object)]
pub struct StartOutcome {
    pub started: bool,
    /// Another Nx process runs it
    pub shared: bool,
    pub terminal_output: String,
}

#[napi(object)]
pub struct TaskStatusEntry {
    pub task_id: String,
    #[napi(ts_type = "string")]
    pub status: String,
}

/// What `run()` resolves to
#[napi(object)]
pub struct RunOutcome {
    pub statuses: Vec<TaskStatusEntry>,
    /// Milliseconds since the loops started and since they finished, on a
    /// monotonic clock, for JS's `task-execution` measure
    pub execution: Option<ExecutionTimes>,
    /// What the Rust life cycles' `endCommand` left for JS
    pub command_end: Option<CommandEnd>,
}

#[napi(object)]
pub struct ExecutionTimes {
    pub since_start: f64,
    pub since_end: f64,
}

pub(super) type Job = Box<dyn FnOnce(Rc<Orchestrator>) -> LocalBoxFuture<'static, ()> + Send>;

/// The orchestrator thread's work: each job, then, once `dispose()` drops the
/// sender, the shared tasks it still watches and the children it still reads
pub(super) async fn serve_jobs(
    orchestrator: Rc<Orchestrator>,
    mut jobs: mpsc::UnboundedReceiver<Job>,
) {
    while let Some(job) = jobs.recv().await {
        tokio::task::spawn_local(job(Rc::clone(&orchestrator)));
    }
    orchestrator.shared_tasks_ended().await;
    orchestrator.launcher.readers_ended().await;
}

#[napi]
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
                // Its own task, so a panic rejects the call rather than leaving it pending
                let result = tokio::task::spawn_local(f(Rc::clone(&o)))
                    .await
                    .unwrap_or_else(|e| {
                        let message = match e.try_into_panic() {
                            Ok(payload) => super::panic_message(&*payload),
                            Err(e) => e.to_string(),
                        };
                        let message = o.background.job_panicked(message);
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
        env.spawn_future_with_callback(
            async move {
                sent.map_err(Error::from_reason)?;
                rx.await
                    .map_err(|_| Error::from_reason("The task orchestrator has stopped"))
            },
            |env, result: anyhow::Result<T>| {
                result.map_err(|e| match e.downcast::<DaemonClientError>() {
                    // As the daemon client's own calls reject, for JS to rebuild its error
                    Ok(daemon) => daemon_rejection(env, daemon),
                    Err(e) => Error::from_reason(format!("{:#}", e)),
                })
            },
        )
    }
}

impl TaskOrchestrator {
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

#[napi]
impl TaskOrchestrator {
    #[napi(constructor)]
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        // `nativeTaskGraph` of the full task graph, where hashing or readiness
        // reads it, else of the run's
        #[napi(ts_arg_type = "ExternalObject<TaskGraph>")] graph: &External<TaskGraph>,
        #[napi(ts_arg_type = "ExternalObject<ProjectGraph>")] project_graph: &External<
            Arc<ProjectGraph>,
        >,
        statics: Vec<TaskStatic>,
        options: OrchestratorOptions,
        // The in-process hasher's, so tasks without a custom hasher hash here
        hasher: Option<&TaskHasher>,
        planner: Option<&HashPlanner>,
        // The run's, which the in-process hasher plans from
        ultracache_configurations: Option<&UltracacheConfigurations>,
        // The daemon, where it is on: it checks and records outputs, and
        // hashes where `daemon_hashing` says how
        daemon: Option<&NativeDaemonClient>,
        daemon_hashing: Option<DaemonHashing>,
        #[napi(ts_arg_type = "(call: HostCall) => Promise<any>")] host: HostFn,
        tui_summary: Option<&TuiSummary>,
        // Called once the TUI has closed
        #[napi(ts_arg_type = "() => void")] tui_done: Option<
            ThreadsafeFunction<(), Unknown<'static>, (), Status, false>,
        >,
    ) -> Result<Self> {
        let summary = tui_summary.map(TuiSummary::marks);
        let cwd = std::env::current_dir()?;
        // The checkout's own, as `getLocalDbConnection`, and the shared one, as `getDbConnection`
        let db = db_connection(options.workspace_data_directory.into())?;
        let js_running_tasks = RunningTasksService::new(&External::new(Arc::clone(&db)))
            .map_err(|e| Error::from_reason(e.to_string()))?;
        let history_db = db_connection(options.shared_workspace_data_directory.into())?;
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
        let project_graph = Arc::clone(project_graph);
        let full_graph: &TaskGraph = graph;
        let graph = run_graph(full_graph, options.run_tasks, options.hashes)
            .map_err(|e| Error::from_reason(e.to_string()))?;
        let tui_graph = options.tui.is_some().then(|| graph.clone());
        let graph = IndexedTaskGraph::new(graph)
            .map(Arc::new)
            .map_err(|e| Error::from_reason(e.to_string()))?;
        let continuous_ids = graph
            .tasks()
            .filter(|t| t.is_continuous())
            .map(|t| t.id.clone())
            .collect();
        if statics.len() != graph.len() {
            return Err(Error::from_reason(
                "Task statics are not aligned with the task graph",
            ));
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
            notify_task_pids: !forked_executor && task_io::has_task_pid_subscribers(),
            parallel: discrete_parallel(run.parallel, run.max_parallel),
            bail: options.bail,
            do_not_skip_cache: run.skip_nx_cache != Some(true),
            capture_stderr: run.capture_stderr == Some(true),
            tui_enabled,
            ci: crate::native::utils::ci::is_ci(),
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
            collect_task_inputs: task_io::has_task_input_subscribers(),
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
        let max_cache_size = crate::native::cache::cache::resolve_max_cache_size(
            options.nx_json.max_cache_size.as_ref(),
            &options.cache_directory,
        )?;
        let cache = Arc::new(
            NxCache::new(
                config.workspace_root.clone(),
                options.cache_directory.into(),
                &External::new(Arc::clone(&history_db)),
                None,
                Some(max_cache_size),
            )
            .map_err(|e| Error::from_reason(e.to_string()))?,
        );
        let details = TaskDetails::new(&External::new(Arc::clone(&history_db)))?;
        let task_history = NxTaskHistory::new(&External::new(history_db))?;
        let daemon = daemon.map(NativeDaemonClient::client);
        let hashing = match (hasher, planner, &daemon, daemon_hashing) {
            (Some(hasher), Some(planner), ..) => Some(Arc::new(NativeHasher {
                hasher: hasher.clone(),
                planner: planner.clone(),
                graph: full_graph.clone(),
                cwd: cwd.to_string_lossy().into_owned(),
                ultracache_configurations: ultracache_configurations
                    .map(UltracacheConfigurations::reopened),
                custom_hasher_task_ids: options.custom_hasher_task_ids.unwrap_or_default(),
                details,
            }) as Arc<dyn TaskHashing>),
            (_, _, Some(daemon), Some(request)) => Some(Arc::new(DaemonHasher {
                client: daemon.clone(),
                runner_options: request.runner_options,
                task_graph: request.task_graph,
                cwd: cwd.to_string_lossy().into_owned(),
                ultracache_configurations_version: request.ultracache_configurations_version,
                details,
            }) as Arc<dyn TaskHashing>),
            _ => None,
        };
        let invocation_ancestor_pids = invocation_ancestor_pids();
        // `getInvocationRootPid`
        let invocation_root_pid = invocation_ancestor_pids
            .first()
            .copied()
            .unwrap_or_else(std::process::id);

        let task_io = threaded_subscribers();
        let (jobs_tx, jobs_rx) = mpsc::unbounded_channel::<Job>();
        // Weak, so the TUI does not keep the orchestrator's thread alive
        #[cfg(not(test))]
        if let Some(tui) = &config.tui {
            let jobs = jobs_tx.downgrade();
            tui.on_forced_shutdown(move || {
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
            });
            tui.start(Box::new(move || {
                if let Some(done) = &tui_done {
                    done.call(
                        (),
                        napi::threadsafe_function::ThreadsafeFunctionCallMode::Blocking,
                    );
                }
            }))?;
        }
        #[cfg(test)]
        let _ = tui_done;
        let terminal = terminal::Owner::new(config.tui.is_some());
        let rust_life_cycles = life_cycles.clone();
        // As `getCache` calls it
        super::db_cache_enabled(config.color_supported, config.tui.is_some());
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
                    let tracker = TaskInvocationTracker::new(
                        &External::new(Arc::clone(&db)),
                        invocation_root_pid,
                        invocation_ancestor_pids,
                    )
                    .ok();
                    let running_tasks =
                        RunningTasksService::new(&External::new(db))
                            .ok()
                            .map(|running_tasks| {
                                Box::new(RefCell::new(running_tasks)) as Box<dyn RunningTasksTable>
                            });
                    let host: Rc<dyn Host> = Rc::new(TsfnHost {
                        call: host,
                        colors: config.color_supported,
                        tui: config.tui.is_some(),
                        task_io,
                        summary,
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
                        Some(Box::new(|| {
                            Rc::new(Arc::new(HttpRemoteCache::new())) as Rc<dyn RemoteCache>
                        }) as RemoteCacheSource),
                        hashing,
                        daemon.map(|daemon| Rc::new(daemon) as Rc<dyn OutputsDaemon>),
                        members,
                    );
                    serve_jobs(orchestrator, jobs_rx).await;
                });
            })
            .map_err(|e| Error::from_reason(e.to_string()))?;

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
    #[napi]
    pub fn set_cloud_message(&self, message: String) {
        if let Some(tui) = &self.tui {
            tui.__set_cloud_message(message);
        }
    }

    /// Starts and ends the TUI's command, for a run that failed before it started one
    #[napi]
    pub fn end_tui(&self, thread_count: u32, summary: Option<PerformanceSummaryPayload>) {
        if let Some(tui) = &self.tui {
            tui.start_command_from_rust(Some(thread_count));
            tui.end_command_from_rust(summary);
        }
    }

    #[napi]
    pub fn init<'env>(&self, env: &'env Env) -> Result<PromiseRaw<'env, ()>> {
        self.run_job(env, |o| async move { o.init().await }.boxed_local())
    }

    /// `run()` between JS's `startCommand` and `endCommand`, after which the
    /// Rust life cycles end
    #[napi]
    pub fn run<'env>(&self, env: &'env Env) -> Result<PromiseRaw<'env, RunOutcome>> {
        self.run_job(env, move |o| {
            async move {
                let command_end = o.run().await?;
                let statuses = o
                    .completed_tasks()
                    .into_iter()
                    .map(|(task_id, status)| TaskStatusEntry {
                        task_id,
                        status: status.as_str().into(),
                    })
                    .collect();
                let execution =
                    o.execution_times()
                        .map(|(since_start, since_end)| ExecutionTimes {
                            since_start,
                            since_end,
                        });
                Ok(RunOutcome {
                    statuses,
                    execution,
                    command_end,
                })
            }
            .boxed_local()
        })
    }

    /// `PerformanceAnalysis.summary()` from the Rust life cycles
    #[napi]
    pub fn performance_summary(&self, env: PerformanceEnv) -> Option<PerformanceSummary> {
        self.life_cycles.performance_summary(&env)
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
                o.processor.process_tasks(&idxs);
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
    ) -> Result<PromiseRaw<'env, Vec<OrchestratorTaskResult>>> {
        self.run_job(env, move |o| {
            async move {
                let idxs = task_ids
                    .iter()
                    .map(|id| o.task_idx(id))
                    .collect::<anyhow::Result<Vec<_>>>()?;
                let results = o
                    .resolve_cached_tasks(do_not_skip_cache, &idxs, group_id as usize)
                    .await?;
                Ok(results.into_iter().map(Into::into).collect())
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
    ) -> Result<PromiseRaw<'env, OrchestratorTaskResult>> {
        self.run_job(env, move |o| {
            async move {
                let idx = o.task_idx(&task_id)?;
                let is_last_task = o.is_last_task();
                let result = o
                    .run_task_directly(do_not_skip_cache, idx, group_id as usize, is_last_task)
                    .await?;
                Ok(result.into())
            }
            .boxed_local()
        })
    }

    /// The next batch the schedule holds, if any
    #[napi]
    pub fn next_batch(&self) -> Result<Option<ScheduledBatch>> {
        let Some((batch, native)) = self.run_job_blocking(|o| {
            o.next_batch().map(|b| {
                let native = native_batch(&o, &b);
                (b, native)
            })
        })?
        else {
            return Ok(None);
        };
        self.batches.borrow_mut().insert(batch.id.clone(), batch);
        Ok(Some(native))
    }

    #[napi]
    pub fn apply_from_cache_or_run_batch<'env>(
        &self,
        env: &'env Env,
        do_not_skip_cache: bool,
        batch_id: String,
        group_id: u32,
    ) -> Result<PromiseRaw<'env, Vec<OrchestratorTaskResult>>> {
        let batch = self.batches.borrow_mut().remove(&batch_id);
        self.run_job(env, move |o| {
            async move {
                let batch =
                    batch.ok_or_else(|| anyhow::anyhow!("No batch {batch_id} was handed out"))?;
                let results = o
                    .apply_from_cache_or_run_batch(do_not_skip_cache, batch, group_id as usize)
                    .await?;
                Ok(results.into_iter().map(Into::into).collect())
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
        #[napi(ts_arg_type = "(event: ContinuousEvent) => void")] on_event: ContinuousEventFn,
    ) -> Result<PromiseRaw<'env, StartOutcome>> {
        self.run_job(env, move |o| {
            async move {
                let idx = o.task_idx(&task_id)?;
                let js_handle = Rc::new(TsfnJsHandle(on_event));
                Ok(
                    match o
                        .start_continuous_task(idx, group_id as usize, Some(js_handle))
                        .await?
                    {
                        super::StartOutcome::Started => StartOutcome {
                            started: true,
                            shared: false,
                            terminal_output: String::new(),
                        },
                        super::StartOutcome::Shared => StartOutcome {
                            started: true,
                            shared: true,
                            terminal_output: String::new(),
                        },
                        super::StartOutcome::Noop(terminal_output) => StartOutcome {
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

    /// Whether a JS handle reads its task's output; blocking, so a subscribe
    /// misses nothing printed after it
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

    /// Which of `ids` some Nx process runs
    #[napi]
    pub fn running_tasks(&self, ids: Vec<String>) -> anyhow::Result<Vec<String>> {
        self.running_tasks.get_running_tasks(ids)
    }

    /// Removes this process's claims on the run's continuous tasks' rows
    #[napi]
    pub fn release_continuous_rows(&self) -> anyhow::Result<()> {
        for id in &self.continuous_ids {
            self.running_tasks.remove_running_task(id.clone())?;
        }
        Ok(())
    }

    /// Kills the children this orchestrator spawned, for a process exit hook
    #[napi]
    pub fn kill_spawned_processes(&self) {
        kill_live_pids(&self.live_pids, false);
    }

    /// Kills the forks and batch workers still running, as JS's `dispose`
    /// does, and ends the orchestrator thread once no shared task is watched
    /// and no child is read; calls still in flight then are cancelled and reject
    #[napi]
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

/// The children disposed orchestrators left running, such as a server a
/// `readyWhen` left, which nx kills as it exits, as run-commands does its own
static LEFT_RUNNING: Mutex<Vec<LivePids>> = Mutex::new(Vec::new());

#[napi]
pub fn kill_processes_left_running() {
    for live in LEFT_RUNNING.lock().unwrap().iter() {
        kill_live_pids(live, false);
    }
}

/// `getThreadPoolSize`'s `--parallel`: false is 1, and true, empty or unset is
/// `maxParallel`, or 3. A value that is not a number counts as 3
fn discrete_parallel(
    parallel: Option<Either3<f64, bool, String>>,
    max_parallel: Option<Either<f64, String>>,
) -> usize {
    let number = |text: &str| text.trim().parse::<f64>().ok().filter(|n| !n.is_nan());
    let max = || match max_parallel {
        Some(Either::A(n)) if n != 0.0 && !n.is_nan() => n,
        Some(Either::B(text)) if !text.is_empty() => number(&text).unwrap_or(3.0),
        _ => 3.0,
    };
    let parallel = match parallel {
        Some(Either3::B(false)) => 1.0,
        Some(Either3::C(text)) if text == "false" => 1.0,
        None | Some(Either3::B(true)) => max(),
        Some(Either3::C(text)) if text.is_empty() || text == "true" => max(),
        Some(Either3::A(n)) => n,
        Some(Either3::C(text)) => number(&text).unwrap_or(3.0),
    };
    parallel as usize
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

fn native_batch(o: &Orchestrator, batch: &BatchGraph) -> ScheduledBatch {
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
