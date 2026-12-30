use std::cell::{Cell, RefCell};
use std::collections::{HashMap, HashSet};
use std::rc::Rc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures::future::LocalBoxFuture;
use futures::{FutureExt, TryFutureExt};
use serde_json::{Value, json};

use super::command_planning::{ForkPlan, TaskPlan};
use super::host::{BatchEnd, BatchFork, Host, HostCalls, StatusUpdate, TaskResult, TaskStatus};
use super::launcher::{JsHandle, cannot_run_message};
use super::life_cycle::{Hook, HostLifeCycle, LifeCycle, Printed, TasksEnded, heard};
use super::output::{Entry, test_colors};
use super::{
    LocalCache, Orchestrator, OrchestratorConfig, OutputsDaemon, ProcessEnv, ProducerReadyWhen,
    ProducerWait, ReadyWhenInputs, RemoteCache, RemoteCacheSource, RunningTasksTable, TaskStatic,
};
use crate::native::cache::cache::{CacheRestore, CachedOutputs, CachedResult};
use crate::native::config::project::{TaskUltracacheSettings, UltracacheMode};
use crate::native::db::initialize::initialize_db;
use crate::native::project_graph::hashing::{HashingProjectGraph, Target};
use crate::native::tasks::graph::IndexedTaskGraph;
use crate::native::tasks::graph::{PerTask, TaskIdx};
use crate::native::tasks::hashing::task_hashing::{
    DetailsRow, PartialHash, SettledHashes, TaskHashing,
};
use crate::native::tasks::orchestrator::launcher::readiness::ready_when::{self, ReadyWhen};
use crate::native::tasks::running_tasks_service::{RunningTasksService, TaskReadiness};
use crate::native::tasks::task_history::test_history;
use crate::native::tasks::task_invocation_tracker::TaskInvocationTracker;
use crate::native::tasks::task_io::{TaskInputInfo, TaskOutputsUpdate, TaskPidUpdate};
use crate::native::tasks::types::Task;
use crate::native::tasks::types::{TaskGraphEdge, TaskTarget};
use crate::native::workspace::outputs_tracking::{OutputFile, TaskOutputs};
use napi::Either;
use napi::bindgen_prelude::External;
use nx_js_value::JsValue;

/// Holds `hits` by hash, `(code, terminal output)`, and records each write
#[derive(Default)]
struct FakeCache {
    /// The cache directory holds entries the database doesn't know
    out_of_sync: bool,
    sync_checks: AtomicUsize,
    /// The cache directory, `cache` unless set
    directory: Option<String>,
    hits: HashMap<String, (i16, String)>,
    get_delay: Duration,
    restore_delay: Duration,
    puts: Mutex<Vec<String>>,
    put_delay: Duration,
    /// Shared with the host, to order writes among host calls
    events: Option<Arc<Mutex<Vec<String>>>>,
    apply_delay: Duration,
    applying: AtomicUsize,
    most_applying: AtomicUsize,
    finished_runs: AtomicUsize,
    /// Terminal output files by hash, without a `directory`
    kept: Mutex<HashMap<String, String>>,
    keep_delay: Duration,
    recorded: Mutex<Vec<(String, u64)>>,
    /// Methods that fail
    failing: Vec<&'static str>,
}

mod batch;
mod caching;
mod continuous;
mod envs;
mod failures;
mod fake_host;
mod fakes;
mod forks;
mod hashing;
mod life_cycles;
mod logs;
mod planning;
mod run_commands;

use fake_host::*;
use logs::*;

type ChunkHook = Rc<RefCell<Option<Box<dyn Fn()>>>>;

/// Answers as the napi `TaskOrchestrator` does for tasks Rust runs itself, and
/// logs each call as `<kind> <task ids>`
#[derive(Default)]
struct FakeHost {
    log: RefCell<Vec<String>>,
    /// The orchestrator's cache: set as it is built, unless a test set it
    cache: RefCell<Option<Arc<FakeCache>>>,
    post_run_delay: Duration,
    /// A JS remote cache's entries by hash, `(code, terminal output)`. It
    /// fails to read `h-err*`
    remote_hits: Option<HashMap<String, (i32, String)>>,
    remote_calls: RefCell<Vec<String>>,
    ci: bool,
    /// The daemon says the outputs of the hashes `h-kept*` are on disk
    daemon: bool,
    /// What the daemon was asked to record
    recorded: RefCell<Vec<TaskOutputs>>,
    post_runs: RefCell<Vec<Value>>,
    events: Option<Arc<Mutex<Vec<String>>>>,
    http: Option<Rc<FakeRemote>>,
    warnings: RefCell<Vec<String>>,
    hashing: Option<Arc<FakeHashing>>,
    set_hashes: RefCell<Vec<Value>>,
    /// Set by `hashTasks` and `setTaskHashes`, as on JS's tasks
    task_hashes: RefCell<HashMap<String, String>>,
    /// Every call with its payload
    calls: RefCell<Vec<(String, Value)>>,
    /// What a batch's worker is forked with
    batch_worker: Option<super::BatchWorker>,
    /// How long each `continuousOutput` takes
    chunk_delay: Duration,
    /// Given to the orchestrator
    tracker: RefCell<Option<TaskInvocationTracker>>,
    life_cycles: Option<crate::native::tasks::life_cycles::LifeCycleSet>,
    /// Given to the orchestrator in place of `FakeRunningTasks`
    running_tasks: RefCell<Option<Box<dyn RunningTasksTable>>>,
    /// Each server target's `readyWhen`
    ready_whens: HashMap<String, Value>,
    ready_signal_socket: Option<Result<String, String>>,
    /// The workspace root and `process.env`, for task envs
    workspace: Option<std::path::PathBuf>,
    process_env: HashMap<String, String>,
    /// Changes the config after the rest is set
    configure: Option<fn(&mut OrchestratorConfig)>,
    /// Tasks the fork graphs hold besides `a` and `b`
    fork_graph_tasks: Vec<&'static str>,
    /// A `writeTaskOutput` of a chunk with this text panics
    panicking_chunk: Option<&'static str>,
    /// A `writeTaskOutput` of a chunk with this text runs the hook, once set
    chunk_hook: Option<(&'static str, ChunkHook)>,
    /// Calls of these kinds fail
    failing_calls: Vec<&'static str>,
    /// Calls of these kinds take this long
    slow_calls: Vec<(&'static str, Duration)>,
    /// Each run-commands task's `runCommandsOptions`
    run_commands_options: HashMap<String, String>,
    /// Each atomized task's `envOwnerTarget`
    env_owner_targets: HashMap<String, (String, Option<String>)>,
    /// Each forked task's fork message, and what forks run
    fork_messages: HashMap<String, String>,
    /// `getExecutorNameForTask` per task, where the id doesn't say
    executor_names: HashMap<String, Option<String>>,
    ready_when_inputs: HashMap<String, Arc<ReadyWhenInputs>>,
    ready_producers: HashMap<String, Vec<String>>,
    probed_producers: HashMap<String, Vec<String>>,
    ready_url_producers: HashSet<String>,
    waited_producers: HashSet<String>,
    continuous_dependencies: HashSet<String>,
    producer_ready_whens: HashMap<String, ProducerReadyWhen>,
    fork_argv: Vec<String>,
    /// Whether there is a TUI, whose hooks Rust calls into `tui_log`
    tui: bool,
    tui_log: RefCell<Vec<String>>,
}

/// Hashes `id` as `p-{id}`, fails an `unhashed-bad` one and an
/// `unhashed-late` one hashed again, and keeps the envs it was given
#[derive(Default)]
struct FakeHashing {
    envs: Mutex<HashMap<String, HashMap<String, String>>>,
    /// The ids of each call
    batches: Mutex<Vec<Vec<String>>>,
    /// `(hash, project, target)` of each recorded detail
    details: Mutex<Vec<(String, String, String)>>,
}

/// The HTTP cache: entries by hash, `(code, terminal output)`
#[derive(Default)]
struct FakeRemote {
    hits: HashMap<String, (i16, String)>,
    /// Every retrieve fails with this status
    retrieve_failure: Option<napi::Status>,
    retrieves: RefCell<Vec<String>>,
    /// Each attempt
    stores: RefCell<Vec<String>>,
    /// The first this many stores fail
    store_failures: Cell<usize>,
    /// Stores of these hashes fail fatally, as a 401 does
    rejected: Vec<&'static str>,
    store_delay: Duration,
    storing: Rc<Cell<usize>>,
    most_storing: Rc<Cell<usize>>,
    /// Shared with the local cache, to order stores among its writes
    events: Option<Arc<Mutex<Vec<String>>>>,
}

impl FakeHost {
    fn record(&self, kind: &str, payload: Value) {
        let ids = task_ids(&payload);
        self.calls.borrow_mut().push((kind.to_string(), payload));
        self.log
            .borrow_mut()
            .push(format!("{kind} {}", ids.join(",")));
        if let Some(events) = &self.events {
            events
                .lock()
                .unwrap()
                .push(format!("{kind} {}", ids.join(",")));
        }
    }

    /// Records a log as the host calls Rust made before it traced them: a
    /// warning's title, then its body after a blank line
    fn logged(&self, level: tracing::Level, message: &str) {
        let (kind, payload) = match level {
            tracing::Level::WARN => {
                let (title, body) = message.split_once("\n\n").unwrap_or((message, ""));
                self.warnings.borrow_mut().push(title.to_string());
                let body: Vec<&str> = body.lines().collect();
                ("warn", json!({ "title": title, "bodyLines": body }))
            }
            level => (
                "log",
                json!({ "message": message, "error": level == tracing::Level::ERROR }),
            ),
        };
        self.record(kind, payload);
    }
}

thread_local! {
    /// The host whose orchestrator runs on this thread
    static LOGGING_TO: RefCell<std::rc::Weak<FakeHost>> = const { RefCell::new(std::rc::Weak::new()) };
}

/// Runs `(task, dependencies)` and returns the host calls in order
fn run(
    tasks: &[(&str, &[&str])],
    parallel: usize,
    bail: bool,
    post_run_delay: Duration,
) -> Vec<String> {
    let host = FakeHost {
        post_run_delay,
        ..Default::default()
    };
    run_on(host, Arc::default(), false, false, tasks, parallel, bail)
        .log
        .take()
}

/// Runs `(task, dependencies)`, cacheable or not, and returns the host
fn run_on(
    host: FakeHost,
    cache: Arc<FakeCache>,
    cacheable: bool,
    has_outputs: bool,
    tasks: &[(&str, &[&str])],
    parallel: usize,
    bail: bool,
) -> Rc<FakeHost> {
    let (host, o) = orchestrator(host, cache, cacheable, has_outputs, tasks, parallel, bail);
    let continuous = tasks
        .iter()
        .filter(|(id, _)| id.starts_with("serve"))
        .count();
    block_on(async {
        o.init().await.unwrap();
        tokio::time::timeout(Duration::from_secs(10), o.run_loops(parallel, continuous))
            .await
            .expect("the run finishes")
            .unwrap();
        // Stops the continuous tasks, as the end of a run does
        if continuous > 0 {
            o.cleanup().await.unwrap();
        }
    });
    host
}

/// Logs each write in the host's log. No other process runs anything.
struct FakeRunningTasks(Rc<FakeHost>);

impl FakeRunningTasks {
    fn log(&self, kind: &str, id: &str) -> anyhow::Result<()> {
        self.0.log.borrow_mut().push(format!("{kind} {id}"));
        if let Some(events) = &self.0.events {
            events.lock().unwrap().push(format!("{kind} {id}"));
        }
        if self.0.failing_calls.iter().any(|k| *k == kind) {
            anyhow::bail!("{kind} failed");
        }
        Ok(())
    }
}

fn orchestrator(
    host: FakeHost,
    cache: Arc<FakeCache>,
    cacheable: bool,
    has_outputs: bool,
    tasks: &[(&str, &[&str])],
    parallel: usize,
    bail: bool,
) -> (Rc<FakeHost>, Rc<Orchestrator>) {
    let unchanged = |_: &mut OrchestratorConfig, _: &mut PerTask<TaskStatic>| {};
    orchestrator_with(
        host,
        cache,
        cacheable,
        has_outputs,
        tasks,
        parallel,
        bail,
        unchanged,
    )
}

/// `orchestrator`, with its config and statics changed before it is built
#[allow(clippy::too_many_arguments)]
fn orchestrator_with(
    host: FakeHost,
    cache: Arc<FakeCache>,
    cacheable: bool,
    has_outputs: bool,
    tasks: &[(&str, &[&str])],
    parallel: usize,
    bail: bool,
    change: impl FnOnce(&mut OrchestratorConfig, &mut PerTask<TaskStatic>),
) -> (Rc<FakeHost>, Rc<Orchestrator>) {
    let ids: Vec<&str> = tasks.iter().map(|(id, _)| *id).collect();
    let edges = |deps: &[&str]| -> Vec<TaskGraphEdge> {
        deps.iter()
            .map(|d| TaskGraphEdge {
                id: d.to_string(),
                wait_for: None,
                inputs: None,
            })
            .collect()
    };
    // `~serve` is a continuous dependency on `serve`
    let split = |deps: &[&str], continuous: bool| -> Vec<TaskGraphEdge> {
        let deps: Vec<&str> = deps
            .iter()
            .filter(|d| d.starts_with('~') == continuous)
            .map(|d| d.trim_start_matches('~'))
            .collect();
        edges(&deps)
    };
    let graph = IndexedTaskGraph::from_parts(
        ids.iter()
            .map(|id| Task {
                id: id.to_string(),
                target: TaskTarget {
                    project: id.to_string(),
                    target: "t".into(),
                    configuration: None,
                },
                project_root: None,
                continuous: Some(id.starts_with("serve")),
                parallelism: Some(true),
                cache: cacheable && !id.starts_with("uncached"),
                outputs: if has_outputs {
                    vec!["{projectRoot}/dist".into()]
                } else {
                    vec![]
                },
                hash: (!id.starts_with("unhashed") && !id.starts_with("custom"))
                    .then(|| format!("h-{id}")),
                ultracache: id.contains("untraced").then(|| TaskUltracacheSettings {
                    mode: Some(UltracacheMode::Off),
                    ..Default::default()
                }),
                ..Default::default()
            })
            .collect(),
        tasks
            .iter()
            .filter(|(_, deps)| deps.is_empty())
            .map(|(id, _)| id.to_string())
            .collect(),
        tasks.iter().map(|(_, deps)| split(deps, false)).collect(),
        tasks.iter().map(|(_, deps)| split(deps, true)).collect(),
    )
    .unwrap();
    let forked = |id: &str| host.fork_messages.contains_key(id) || id.starts_with("fork");
    let executor_name = |id: &str| -> Option<String> {
        host.executor_names.get(id).cloned().unwrap_or_else(|| {
            Some(
                if id.ends_with("noop") {
                    "nx:noop"
                } else if forked(id) {
                    "@nx/fake:exec"
                } else {
                    "nx:run-commands"
                }
                .into(),
            )
        })
    };
    let project_graph = Arc::new(project_graph(
        graph.tasks().map(|t| (t, executor_name(&t.id))),
    ));
    let mut statics: PerTask<TaskStatic> = ids
        .iter()
        .map(|id| {
            let executor_name = executor_name(id);
            let run_commands = executor_name.as_deref() == Some("nx:run-commands");
            let ready_when = host.ready_when_inputs.get(*id).cloned().or_else(|| {
                let config = match *id {
                    id if host.ready_whens.contains_key(id) => host.ready_whens[id].clone(),
                    id if id.contains("unchecked") => json!({ "port": "nope" }),
                    id if id.contains("ready-on-start") => json!({ "port": 0 }),
                    _ => return None,
                };
                Some(server_ready_when(id, config))
            });
            TaskStatic {
                batch_info: Ok((false, false)),
                has_ready_when_config: ready_when.is_some(),
                overrides_hash: String::new(),
                command_hash: id.starts_with("unhashed").then(|| format!("cmd-{id}")),
                env_owner_target: host.env_owner_targets.get(*id).cloned(),
                stream_output: id.starts_with("streamed")
                    || matches!(
                        *id,
                        "serve-streamed-here" | "fork-streamed" | "fork-prefixed"
                    )
                    || id.starts_with("fork-direct-streamed")
                    || id.starts_with("fork-pty")
                    || plan(id)["streamOutput"] == true,
                run_commands_options: host
                    .run_commands_options
                    .get(*id)
                    .cloned()
                    .or_else(|| run_commands.then(|| run_commands_input(id)).flatten()),
                fork_message: host
                    .fork_messages
                    .get(*id)
                    .cloned()
                    .or_else(|| id.starts_with("fork").then(|| fork_message(id))),
                direct_output: id.contains("-direct"),
                ready_when,
            }
        })
        .collect();
    let http_cache_source = host.http.clone().map(|remote| {
        Box::new(move || Rc::clone(&remote) as Rc<dyn RemoteCache>) as RemoteCacheSource
    });
    let hashing = host
        .hashing
        .clone()
        .map(|hashing| hashing as Arc<dyn TaskHashing>);
    let cache = Arc::clone(host.cache.borrow_mut().get_or_insert(cache));
    let host = Rc::new(host);
    log_to(&host);
    let mut config = OrchestratorConfig {
        ci: host.ci,
        parallel,
        bail,
        do_not_skip_cache: true,
        capture_stderr: ids.iter().any(|id| id.contains("-direct")),
        // As picocolors with colors on
        color_supported: ids.iter().any(|id| id.contains("colored")),
        notify_task_pids: ids.iter().any(|id| id.contains("unchecked")),
        prints_task_output: true,
        workspace_root: host
            .workspace
            .clone()
            .unwrap_or_else(|| "/nx-orchestrator-tests/no-workspace".into()),
        process_env: ProcessEnv(Arc::new({
            let mut env = host.process_env.clone();
            if env.is_empty() {
                env.insert("PATH".into(), "/usr/bin:/bin".into());
            }
            if ids.iter().any(|id| id.contains("prefixed")) {
                env.insert("NX_PREFIX_OUTPUT".into(), "true".into());
            }
            env
        })),
        fork_argv: match ids.iter().any(|id| id.starts_with("fork")) {
            true if host.fork_argv.is_empty() => fork_argv(&ids),
            _ => host.fork_argv.clone(),
        },
        fork_cwd: std::env::temp_dir().to_string_lossy().into(),
        // A pty fork's task is the one `nx run` started
        pty_supported: ids.iter().any(|id| id.starts_with("fork-pty")),
        initiating_project: ids
            .iter()
            .find(|id| id.starts_with("fork-pty"))
            .map(|id| id.to_string()),
        ready_signal_socket: host.ready_signal_socket.clone(),
        ready_producers: host.ready_producers.clone(),
        probed_producers: host.probed_producers.clone(),
        ready_url_producers: host.ready_url_producers.clone(),
        waited_producers: host.waited_producers.clone(),
        continuous_dependencies: host.continuous_dependencies.clone(),
        producer_ready_whens: host.producer_ready_whens.clone(),
        batch_worker: host.batch_worker.clone(),
        ..Default::default()
    };
    if let Some(configure) = host.configure {
        configure(&mut config);
    }
    change(&mut config, &mut statics);
    let tracker = host.tracker.take();
    let running_tasks = host
        .running_tasks
        .take()
        .unwrap_or_else(|| Box::new(FakeRunningTasks(Rc::clone(&host))));
    let o = Orchestrator::new(
        Rc::clone(&host) as Rc<dyn Host>,
        Arc::new(graph),
        config,
        project_graph,
        statics,
        tracker,
        Some(running_tasks),
        test_history(&[]),
        cache,
        http_cache_source,
        hashing,
        host.daemon
            .then(|| Rc::new(FakeDaemon(Rc::clone(&host))) as Rc<dyn OutputsDaemon>),
        life_cycles(&host),
    );
    (host, o)
}

/// A TUI, JS's composite, then the Rust life cycles `host` was given
fn life_cycles(host: &Rc<FakeHost>) -> Vec<Box<dyn LifeCycle>> {
    let mut members: Vec<Box<dyn LifeCycle>> = vec![
        Box::new(FakeTui(Rc::clone(host))),
        Box::new(HostLifeCycle(Rc::clone(host) as Rc<dyn Host>)),
    ];
    if let Some(rust) = host.life_cycles.clone() {
        members.push(Box::new(rust));
    }
    members
}

/// Logs the statuses, readiness and timings it is set as the host calls they
/// once were, and its life cycle hooks as `tui:` entries when `tui` is set
struct FakeTui(Rc<FakeHost>);

impl FakeTui {
    fn hook(&self, entry: String) -> Hook<'_> {
        if self.0.tui {
            self.0.log.borrow_mut().push(format!("tui:{entry}"));
            self.0.tui_log.borrow_mut().push(entry);
        }
        heard()
    }

    fn set(&self, kind: &'static str, payload: Value) -> Hook<'_> {
        self.0.call(kind, payload).map_ok(|_| ()).boxed_local()
    }

    fn printed(outputs: &[Printed]) -> String {
        let shown: Vec<String> = outputs
            .iter()
            .map(|o| format!("{}={}", o.task_id, o.terminal_output))
            .collect();
        format!("print {}", shown.join(","))
    }
}

struct FakeDaemon(Rc<FakeHost>);

/// Runs `future` on a runtime like the orchestrator thread's
fn block_on<T>(future: impl std::future::Future<Output = T>) -> T {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .enable_io()
        .build()
        .unwrap();
    tokio::task::LocalSet::new().block_on(&runtime, future)
}

fn unchecked_warning(reason: &str) -> String {
    format!(
        "{reason} Nothing in this run waits for it to be ready, so it runs without a readiness check."
    )
}

fn position(log: &[String], line: &str) -> usize {
    log.iter()
        .position(|l| l == line)
        .unwrap_or_else(|| panic!("no \"{line}\" in {log:#?}"))
}

fn started(log: &[String], id: &str) -> usize {
    log.iter()
        .position(|l| *l == format!("startTasks {id}"))
        .unwrap_or_else(|| panic!("{id} never started in {log:#?}"))
}

const NONE: &[&str] = &[];

const POST_RUN: Duration = Duration::from_millis(200);

/// The exited planned task `postRunSteps` printed first: one printed without a cache status
fn exited(post_run: &Value) -> Value {
    let print = post_run["print"].as_array().unwrap();
    print
        .iter()
        .find(|t| !t["status"].as_str().unwrap().contains("cache"))
        .map_or(Value::Null, |t| t["taskId"].clone())
}

/// Each task's last `postRunSteps` result and whether it was replayed
fn post_run_results(host: &FakeHost) -> HashMap<String, (Value, bool)> {
    host.post_runs
        .borrow()
        .iter()
        .flat_map(|p| {
            // A replay prints with a cache status; an exited task does not
            let print = p["print"].as_array().unwrap();
            p["results"]
                .as_array()
                .unwrap()
                .iter()
                .map(move |r| {
                    let replayed = print.iter().any(|t| {
                        t["taskId"] == r["taskId"]
                            && t["status"].as_str().unwrap().contains("cache")
                    });
                    (
                        r["taskId"].as_str().unwrap().to_string(),
                        (r.clone(), replayed),
                    )
                })
                .collect::<Vec<_>>()
        })
        .collect()
}

fn vars(pairs: &[(&str, &str)]) -> HashMap<String, String> {
    pairs
        .iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect()
}

/// The fork Rust plans for `id`, and the command it logs first
fn planned_fork(
    id: &str,
    env: &[(&str, &str)],
    configure: impl FnOnce(&mut OrchestratorConfig),
) -> (ForkPlan, Option<String>) {
    let workspace = tempfile::tempdir().unwrap();
    let message = r#"{"target":"x","overrides":{"__overrides_unparsed__":["--a"]}}"#;
    let host = FakeHost {
        workspace: Some(workspace.path().into()),
        process_env: vars(env),
        fork_messages: HashMap::from([(id.to_string(), message.to_string())]),
        ..Default::default()
    };
    let (_host, o) = orchestrator_with(
        host,
        Arc::default(),
        false,
        false,
        &[(id, NONE)],
        1,
        false,
        |config, _| configure(config),
    );
    block_on(async {
        o.init().await.unwrap();
        o.processor.load_task_envs(&[ix(0)]).await;
        // `plan_fork`: its TUI rows have no TUI handle
        let (hash, env) = (o.hash(ix(0)), HashMap::new());
        match o.launcher.plan_fork(ix(0), hash.as_deref(), &env).await {
            (TaskPlan::Fork(plan), logged) => (plan, logged),
            _ => panic!("Rust planned no fork for {id}"),
        }
    })
}

/// Under `NX_NATIVE_COMMAND_RUNNER=false`
fn legacy_runner() -> HashMap<String, String> {
    vars(&[
        ("PATH", "/usr/bin:/bin"),
        ("NX_NATIVE_COMMAND_RUNNER", "false"),
    ])
}

/// A cache whose directory holds `terminalOutputs`, as `NxCache` makes it
fn cache_in(dir: &tempfile::TempDir) -> Arc<FakeCache> {
    std::fs::create_dir(dir.path().join("terminalOutputs")).unwrap();
    Arc::new(FakeCache {
        directory: Some(dir.path().to_string_lossy().into()),
        ..Default::default()
    })
}

fn ix(i: usize) -> TaskIdx {
    TaskIdx::new(i)
}

fn batch_of(tasks: &[usize]) -> super::BatchGraph {
    let tasks: Vec<TaskIdx> = tasks.iter().map(|&i| ix(i)).collect();
    super::BatchGraph {
        id: "exec 1".into(),
        executor_name: "exec".into(),
        tasks: tasks.clone(),
        dependencies: vec![vec![]; tasks.len()],
        continuous_dependencies: vec![vec![]; tasks.len()],
        roots: tasks,
    }
}

/// `graph` as JSON text, with `extra` tasks added, each with `fields`
fn fork_graph(graph: &str, extra: &[&str], fields: Value) -> Value {
    let mut graph: Value = serde_json::from_str(graph).unwrap();
    for id in extra {
        let mut task = fields.clone();
        task["id"] = json!(id);
        graph["tasks"][*id] = task;
    }
    json!(graph.to_string())
}

/// A worker that is `script`, reading and writing the channel on fd 3
fn worker(script: &str, capture: Option<&std::path::Path>) -> BatchFork {
    BatchFork {
        argv: vec!["/bin/sh".into(), "-c".into(), script.into()],
        cwd: "/".into(),
        env: HashMap::from([("PATH".into(), std::env::var("PATH").unwrap_or_default())]),
        message: r#"{"type":0}"#.into(),
        capture_path: capture.map(|p| p.to_string_lossy().into_owned()),
    }
}

async fn until(done: impl Fn() -> bool) {
    for _ in 0..500 {
        if done() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("timed out");
}

fn calls_of(host: &FakeHost, kind: &str) -> Vec<Value> {
    host.calls
        .borrow()
        .iter()
        .filter(|(k, _)| k == kind)
        .map(|(_, payload)| payload.clone())
        .collect()
}

/// Each task's last result as JS's `TaskResultsLifeCycle` keeps it: from
/// `endTasks`, and `postRunSteps`' `end` with its output from `results`
fn js_task_results(host: &FakeHost) -> Vec<(String, Value)> {
    let mut kept: Vec<(String, Value)> = vec![];
    for (kind, p) in host.calls.borrow().iter() {
        let ended: Vec<Value> = match kind.as_str() {
            "endTasks" => p["results"].as_array().unwrap().clone(),
            "postRunSteps" => p["end"]
                .as_array()
                .unwrap()
                .iter()
                .map(|e| {
                    let output = p["results"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .find(|r| r["taskId"] == e["taskId"])
                        .map_or(Value::Null, |r| r["terminalOutput"].clone());
                    let mut e = e.clone();
                    e["terminalOutput"] = output;
                    e
                })
                .collect(),
            _ => continue,
        };
        for r in ended {
            let id = r["taskId"].as_str().unwrap().to_string();
            match kept.iter_mut().find(|(i, _)| *i == id) {
                Some(k) => k.1 = r,
                None => kept.push((id, r)),
            }
        }
    }
    kept
}

/// The terminal output a task's run left in the cache
fn kept(host: &FakeHost, id: &str) -> Option<String> {
    let cache = host.cache.borrow().clone().expect("a built orchestrator");
    let hash = format!("h-{id}");
    if cache.directory.is_some() {
        return std::fs::read_to_string(cache.task_outputs_path(&hash)).ok();
    }
    cache.kept.lock().unwrap().get(&hash).cloned()
}

async fn logged(host: &FakeHost, line: &str) {
    let found = tokio::time::timeout(Duration::from_secs(5), async {
        while !host.log.borrow().iter().any(|l| l == line) {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await;
    assert!(found.is_ok(), "no \"{line}\" in {:#?}", host.log.borrow());
}

const SERVE_SCHEMA: &str = r#"{ "properties": {
    "command": { "type": "string" },
    "cwd": { "type": "string" },
    "color": { "type": "boolean", "x-deprecated": "Use FORCE_COLOR." },
    "port": { "type": "number" }
} }"#;

/// A run-commands `serve` this thread plans, with `options` as written, and
/// `ready_when` resolved here against `SERVE_SCHEMA`
fn planned_server(workspace: &std::path::Path, ready_when: Value, options: &str) -> FakeHost {
    planned_server_with_schema(workspace, ready_when, options, SERVE_SCHEMA)
}

fn planned_server_with_schema(
    workspace: &std::path::Path,
    ready_when: Value,
    options: &str,
    schema: &str,
) -> FakeHost {
    let inputs = format!(
        r#"{{ "overrides": {{}}, "configuration": "", "options": {options},
             "readyWhen": {ready_when}, "runCommands": true, "schema": 0,
             "projectRoot": "apps/serve", "projectName": "serve", "relativeCwd": "" }}"#
    );
    let schema: JsValue = serde_json::from_str(schema).unwrap();
    let inputs = parse_inputs(&inputs, &[Some(Arc::new(schema))]).unwrap();
    FakeHost {
        workspace: Some(workspace.into()),
        process_env: vars(&[("PATH", "/usr/bin:/bin")]),
        run_commands_options: HashMap::from([(
            "serve".to_string(),
            format!(r#"{{ "overrides": {{}}, "options": {options} }}"#),
        )]),
        ready_when_inputs: HashMap::from([("serve".to_string(), Arc::new(inputs))]),
        ..Default::default()
    }
}

const SERVING: &str = r#"{ "command": "echo serving; sleep 30" }"#;

/// An orchestrator for `serve` alone, with `configure` applied
fn configured(configure: fn(&mut OrchestratorConfig)) -> (Rc<FakeHost>, Rc<Orchestrator>) {
    let (host, o) = orchestrator_with(
        FakeHost::default(),
        Arc::default(),
        false,
        false,
        &[("serve", NONE)],
        1,
        false,
        |config, _| configure(config),
    );
    (host, o)
}

/// Rows in which another process runs `serve`, which is ready
/// A row another process holds for `serve`, at this readiness
struct ServeElsewhere(TaskReadiness);

fn run_one(id: &str) -> (Rc<FakeHost>, Value) {
    let host = run_on(
        FakeHost::default(),
        Arc::default(),
        false,
        false,
        &[(id, NONE)],
        1,
        false,
    );
    let result = post_run_results(&host)[id].0.clone();
    (host, result)
}

fn output_of(result: &Value) -> &str {
    result["terminalOutput"].as_str().unwrap()
}

/// A batch worker that is `script`, reading and writing the channel on fd 3
fn batch_worker(script: &str) -> super::BatchWorker {
    super::BatchWorker {
        argv: vec!["/bin/sh".into(), "-c".into(), script.into()],
        env: HashMap::from([("PATH".into(), std::env::var("PATH").unwrap_or_default())]),
    }
}

fn ended(message: Option<&str>, error: Option<&str>, capture: &std::path::Path) -> BatchEnd {
    BatchEnd {
        message: message.map(String::from),
        error: error.map(String::from),
        captured_output_path: Some(capture.to_string_lossy().into_owned()),
    }
}

/// A project graph where each task's target runs `executor`
pub(super) fn project_graph<'a>(
    tasks: impl IntoIterator<Item = (&'a Task, Option<String>)>,
) -> HashingProjectGraph {
    let mut graph = HashingProjectGraph::default();
    for (task, executor) in tasks {
        let project = graph.nodes.entry(task.target.project.clone()).or_default();
        project.targets.insert(
            task.target.target.clone(),
            Target {
                executor,
                ..Default::default()
            },
        );
    }
    graph
}
