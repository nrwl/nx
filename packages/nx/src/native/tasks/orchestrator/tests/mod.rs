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
use super::host::{
    BatchEnd, BatchFork, Host, HostCalls, JsHandle, StatusUpdate, TaskResult, TaskStatus,
};
use super::launcher::cannot_run_message;
use super::life_cycle::{Hook, HostLifeCycle, LifeCycle, Printed, TasksEnded, heard};
use super::output::{Entry, test_colors};
use super::{
    LocalCache, Orchestrator, OrchestratorConfig, OutputsDaemon, ProcessEnv, ProducerReadyWhen,
    ProducerWait, ReadyWhenInputs, RemoteCache, RemoteCacheSource, RunningTasks, TaskStatic,
};
use crate::native::cache::cache::{CacheRestore, CachedOutputs, CachedResult};
use crate::native::db::initialize::initialize_db;
use crate::native::project_graph::types::{ProjectGraph, Target};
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
use crate::native::tasks::types::{
    TaskGraphEdge, TaskTarget, TaskUltracacheSettings, UltracacheMode,
};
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
mod failures;
mod forks;
mod life_cycles;
mod planning;
mod run_commands;

impl LocalCache for FakeCache {
    fn cache_directory(&self) -> String {
        self.directory.clone().unwrap_or_else(|| "cache".into())
    }

    /// As `getTaskOutputsPath` joins it
    fn task_outputs_path(&self, hash: &str) -> String {
        let directory = self.cache_directory();
        let path = std::path::Path::new(&directory).join("terminalOutputs");
        path.join(hash).to_string_lossy().into_owned()
    }

    /// Ignores entries for tasks named `linked*`, as if an output linked outside
    fn apply_remote(
        &self,
        hash: String,
        result: CachedResult,
        _outputs: Vec<String>,
    ) -> anyhow::Result<Option<String>> {
        let applying = self.applying.fetch_add(1, Ordering::SeqCst) + 1;
        self.most_applying.fetch_max(applying, Ordering::SeqCst);
        std::thread::sleep(self.apply_delay);
        self.applying.fetch_sub(1, Ordering::SeqCst);
        Ok(result
            .terminal_output
            .filter(|_| !hash.starts_with("h-linked")))
    }

    fn get_batch(&self, hashes: Vec<String>) -> anyhow::Result<Vec<Option<CachedResult>>> {
        if self.failing.contains(&"get_batch") {
            anyhow::bail!("get_batch failed");
        }
        std::thread::sleep(self.get_delay);
        Ok(hashes
            .iter()
            .map(|h| {
                self.hits.get(h).map(|(code, output)| CachedResult {
                    code: *code,
                    terminal_output: Some(output.clone()),
                    outputs_path: h.clone(),
                    size: None,
                })
            })
            .collect())
    }

    /// Fails on an `unrestorable*` task's entry, as on a read-only output
    fn restore(&self, entries: Vec<CacheRestore>) -> anyhow::Result<Vec<Option<Vec<OutputFile>>>> {
        std::thread::sleep(self.restore_delay);
        let unrestorable =
            |e: &CacheRestore| e.cached_result.outputs_path.starts_with("h-unrestorable");
        if entries.iter().any(unrestorable) {
            anyhow::bail!("Permission denied (os error 13)");
        }
        Ok(entries
            .iter()
            .map(|_| {
                Some(vec![OutputFile {
                    path: "out".into(),
                    stamp: "1:1".into(),
                }])
            })
            .collect())
    }

    fn pin(&self, hashes: Vec<String>) -> anyhow::Result<()> {
        if self.failing.contains(&"pin") {
            anyhow::bail!("the disk is full");
        }
        if let Some(events) = &self.events {
            events
                .lock()
                .unwrap()
                .push(format!("pin {}", hashes.join(",")));
        }
        Ok(())
    }

    fn unpin(&self, hashes: Vec<String>) -> anyhow::Result<()> {
        if let Some(events) = &self.events {
            events
                .lock()
                .unwrap()
                .push(format!("unpin {}", hashes.join(",")));
        }
        Ok(())
    }

    fn put(
        &self,
        hash: String,
        _terminal_output: String,
        _outputs: Vec<String>,
        _code: i16,
    ) -> anyhow::Result<CachedOutputs> {
        std::thread::sleep(self.put_delay);
        if let Some(events) = &self.events {
            events.lock().unwrap().push(format!("put {hash}"));
        }
        // A `symlinked*` task's outputs sit below a link
        let below_a_link = hash.starts_with("h-symlinked");
        self.puts.lock().unwrap().push(hash);
        Ok(CachedOutputs {
            expanded_outputs: if below_a_link {
                vec!["dist/out".into()]
            } else {
                vec![]
            },
            files: vec![],
            outputs_below_a_link: if below_a_link {
                vec!["dist/out".into()]
            } else {
                vec![]
            },
        })
    }

    fn files_in_sync(&self) -> anyhow::Result<bool> {
        self.sync_checks.fetch_add(1, Ordering::SeqCst);
        Ok(!self.out_of_sync)
    }

    fn finish_run(&self) -> anyhow::Result<()> {
        self.finished_runs.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }

    fn record_terminal_outputs(&self, records: Vec<(String, u64)>) -> anyhow::Result<()> {
        self.recorded.lock().unwrap().extend(records);
        Ok(())
    }

    fn write_terminal_output(&self, hash: &str, output: &str) -> std::io::Result<()> {
        std::thread::sleep(self.keep_delay);
        if let Some(events) = &self.events {
            events.lock().unwrap().push(format!("keep {hash}"));
        }
        if self.directory.is_some() {
            return std::fs::write(self.task_outputs_path(hash), output);
        }
        self.kept.lock().unwrap().insert(hash.into(), output.into());
        Ok(())
    }

    fn append_terminal_output(&self, hash: &str, text: &str) -> std::io::Result<()> {
        if self.directory.is_some() {
            let path = self.task_outputs_path(hash);
            let kept = std::fs::read_to_string(&path).unwrap_or_default();
            return std::fs::write(path, kept + text);
        }
        self.kept
            .lock()
            .unwrap()
            .entry(hash.into())
            .or_default()
            .push_str(text);
        Ok(())
    }

    fn terminal_output_size(&self, hash: &str) -> std::io::Result<u64> {
        if self.failing.contains(&"terminal_output_size") {
            return Err(std::io::Error::other("terminal_output_size failed"));
        }
        if self.directory.is_some() {
            return Ok(std::fs::metadata(self.task_outputs_path(hash))?.len());
        }
        let kept = self.kept.lock().unwrap();
        kept.get(hash)
            .map(|o| o.len() as u64)
            .ok_or_else(|| std::io::ErrorKind::NotFound.into())
    }
}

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
    running_tasks: RefCell<Option<Box<dyn RunningTasks>>>,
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

impl TaskHashing for FakeHashing {
    fn hash(
        &self,
        task_ids: Vec<String>,
        envs: HashMap<String, HashMap<String, String>>,
        _collect_inputs: bool,
    ) -> anyhow::Result<SettledHashes> {
        self.envs.lock().unwrap().extend(envs);
        self.batches.lock().unwrap().push(task_ids.clone());
        Ok(task_ids
            .into_iter()
            .map(|id| {
                let again = || {
                    self.batches
                        .lock()
                        .unwrap()
                        .iter()
                        .flatten()
                        .filter(|i| **i == id)
                        .count()
                        > 1
                };
                if id.starts_with("unhashed-bad") || (id.starts_with("unhashed-late") && again()) {
                    return (id.clone(), Err(format!("Hashing {id} failed")));
                }
                let hash = PartialHash {
                    value: format!("p-{id}"),
                    details: json!({ "node": "v" }),
                    inputs: None,
                    command: None,
                };
                (id, Ok(hash))
            })
            .collect())
    }

    fn record_details(&self, tasks: Vec<DetailsRow>) -> anyhow::Result<()> {
        let rows = tasks.into_iter().map(|t| (t.hash, t.project, t.target));
        self.details.lock().unwrap().extend(rows);
        Ok(())
    }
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

impl RemoteCache for FakeRemote {
    fn retrieve(
        &self,
        hash: String,
        cache_directory: String,
    ) -> LocalBoxFuture<'static, napi::Result<Option<CachedResult>>> {
        self.retrieves.borrow_mut().push(hash.clone());
        let result = match self.retrieve_failure {
            Some(status) => Err(napi::Error::new(status, "the server is down")),
            None => Ok(self.hits.get(&hash).map(|(code, output)| CachedResult {
                code: *code,
                terminal_output: Some(output.clone()),
                outputs_path: format!("{cache_directory}/{hash}"),
                size: None,
            })),
        };
        futures::future::ready(result).boxed_local()
    }

    fn store(
        &self,
        hash: String,
        _cache_directory: String,
        _terminal_output: String,
        _code: u32,
    ) -> LocalBoxFuture<'static, napi::Result<bool>> {
        if let Some(events) = &self.events {
            events.lock().unwrap().push(format!("store {hash}"));
        }
        let rejected = self.rejected.contains(&hash.as_str());
        self.stores.borrow_mut().push(hash);
        if rejected {
            let unauthorized =
                napi::Error::new(napi::Status::InvalidArg, "Unauthorized: bad token");
            return futures::future::ready(Err(unauthorized)).boxed_local();
        }
        let failures = self.store_failures.get();
        self.store_failures.set(failures.saturating_sub(1));
        let (delay, storing, most) = (
            self.store_delay,
            Rc::clone(&self.storing),
            Rc::clone(&self.most_storing),
        );
        async move {
            storing.set(storing.get() + 1);
            most.set(most.get().max(storing.get()));
            tokio::time::sleep(delay).await;
            storing.set(storing.get() - 1);
            if failures > 0 {
                return Err(napi::Error::from_reason("the server is busy"));
            }
            Ok(true)
        }
        .boxed_local()
    }
}

/// What a forked executor does: reads its message, writes, reports, fails
const FORKED: &str = r#"
    read -r line <&3
    [ "$line" = '{"run":1,"overrides":{"__overrides_unparsed__":[]},"taskGraph":{"g":1}}' ] && [ "$NODE_CHANNEL_FD" = 3 ] || exit 9
    printf 'out\r\n\n'; echo err >&2
    echo '{"custom":1}' >&3
    exit 3
"#;

/// A fork that writes its own output, which says what its env tells it to
const DIRECT: &str = r#"
    read -r line <&3
    [ "$line" = '{"run":1,"overrides":{"__overrides_unparsed__":[]},"taskGraph":{"g":1}}' ] || exit 9
    [ -z "${FORCE_COLOR+x}" ] || exit 9
    case "$NX_TERMINAL_OUTPUT_PATH" in *//*) exit 9 ;; */terminalOutputs/h-"$NX_TASK_TARGET_PROJECT") ;; *) exit 9 ;; esac
    printf 'own stream=%s capture=%s\n' "$NX_STREAM_OUTPUT" "$NX_TERMINAL_CAPTURE_STDERR" > "$NX_TERMINAL_OUTPUT_PATH"
    [ "$NX_STREAM_OUTPUT" = true ] && echo direct-marker
    echo '{"custom":1}' >&3
    case "$NX_TASK_TARGET_PROJECT" in *-ok) exit 0 ;; esac
    exit 3
"#;

const FORKED_ON_PTY: &str = r#"
    read -r line <&3
    [ "$line" = '{"run":1,"overrides":{"__overrides_unparsed__":[]},"taskGraph":{"g":1}}' ] && [ "$NODE_CHANNEL_FD" = 3 ] || exit 9
    [ -t 1 ] && : > /dev/tty && echo on-its-tty
    echo '{"custom":1}' >&3
    exit 3
"#;

/// Tasks named `slow*` take a while and `fork*` are forked executors (see
/// `fork_argv`). `serve*` are continuous: `serve-crash` exits 3, `serve-late`
/// runs 5s, `serve-brief` 0.5s, `serve-streamed` streams its header, `serve-unchecked` does too,
/// has no readiness check and reports its pid, and the rest run until killed.
/// `fail*` exit 1, and the others exit at once.
fn plan(id: &str) -> Value {
    if let Some(plan) = styled_plan(id) {
        return plan;
    }
    let command = match id {
        "serve" | "serve-unchecked" | "serve-streamed" | "serve-ready-on-start" => {
            "echo serving; sleep 30"
        }
        "serve-late" => "echo serving; sleep 5",
        "serve-brief" => "echo serving; sleep 0.5",
        "serve-crash" => "echo up; exit 3",
        _ if id.starts_with("slowest") => "sleep 2",
        _ if id.starts_with("slow") => "sleep 0.5",
        _ if id.starts_with("fail") => "exit 1",
        _ => "true",
    };
    let streamed = matches!(id, "serve-unchecked" | "serve-streamed");
    json!({
        "kind": "commands",
        "commands": [command],
        "headers": [if streamed { "> serve\r\n\r\n" } else { "" }],
        "cwd": std::env::temp_dir(),
        "env": { "PATH": "/usr/bin:/bin" },
        "streamOutput": streamed,
        "parallel": false,
    })
}

/// Inputs like those JS sends for a run-commands server whose target sets
/// `ReadyWhenInputs::parse` with the `readyWhen` the JSON holds
pub(super) fn parse_inputs(
    json: &str,
    schemas: &[Option<Arc<JsValue>>],
) -> Option<ReadyWhenInputs> {
    // JS sends no `readyWhen`: napi pairs the graph's config, as here
    let value: Value = serde_json::from_str(json).ok()?;
    let config = ReadyWhen::parse_for(&value["readyWhen"], "app", "serve");
    let JsValue::Object(mut sent) = serde_json::from_str(json).ok()? else {
        return None;
    };
    sent.remove("readyWhen");
    ReadyWhenInputs::parse(&JsValue::Object(sent).stringify(), schemas, config)
}

/// Producers outside the graph whose executor threw `error`
pub(super) fn unread_producer(id: &str, error: &str) -> HashMap<String, ProducerReadyWhen> {
    let ready_when = ProducerReadyWhen {
        has_config: true,
        inputs: None,
        error: Some(error.to_string()),
    };
    HashMap::from([(id.to_string(), ready_when)])
}

/// `readyWhen`: its options, no overrides and an empty schema
fn server_ready_when(id: &str, ready_when: Value) -> Arc<ReadyWhenInputs> {
    let input: Value = serde_json::from_str(&run_commands_input(id).unwrap()).unwrap();
    let inputs = json!({
        "overrides": {}, "configuration": "", "options": input["options"],
        "readyWhen": ready_when, "runCommands": true, "schema": 0,
        "projectRoot": "", "projectName": id, "relativeCwd": "",
    });
    let schema: JsValue = serde_json::from_str(r#"{ "properties": {} }"#).unwrap();
    Arc::new(parse_inputs(&inputs.to_string(), &[Some(Arc::new(schema))]).unwrap())
}

/// The run-commands options Rust plans `plan`'s commands from
fn run_commands_input(id: &str) -> Option<String> {
    let plan = plan(id);
    if plan["kind"] != "commands" {
        return None;
    }
    let styles = plan["styles"].as_array();
    let commands: Vec<Value> = plan["commands"]
        .as_array()
        .unwrap()
        .iter()
        .enumerate()
        .map(|(i, command)| match styles.and_then(|s| s.get(i)) {
            Some(style) => {
                let mut styled = style.clone();
                styled["command"] = command.clone();
                styled
            }
            None => command.clone(),
        })
        .collect();
    let mut options = json!({
        "commands": commands,
        "parallel": plan["parallel"],
        "cwd": plan["cwd"],
        "env": plan["env"],
    });
    if let Some(ready_when) = plan.get("readyWhen") {
        options["readyWhen"] = ready_when.clone();
    }
    let input = json!({ "overrides": { "__overrides_unparsed__": [] }, "options": options });
    Some(input.to_string())
}

/// `par-*` run their commands in parallel, `serial-ok` one at a time;
/// `prefixed*` stream with `NX_PREFIX_OUTPUT`; `*colored*` have colors on
fn styled_plan(id: &str) -> Option<Value> {
    let (commands, extra): (&[&str], Value) = match id {
        "par-ok" => (&["sleep 0.3; echo one", "echo two"], json!({})),
        "serial-ok" => (&["echo one", "echo two"], json!({ "parallel": false })),
        "orphan" => (
            &["echo early; (sleep 1.3; echo late) &"],
            json!({ "parallel": false, "streamOutput": true }),
        ),
        "par-ready-orphan" => (
            &["(sleep 1.3; echo up) & exit 0"],
            json!({ "readyWhen": ["up"] }),
        ),
        "par-fail" => (&["sleep 5", "echo bad; exit 2"], json!({})),
        "par-ready" => (
            &[
                "echo starting; sleep 0.3; echo up; sleep 1; echo late",
                "sleep 1",
            ],
            json!({ "readyWhen": ["up"] }),
        ),
        "par-ready-stays" => (
            &["echo up; sleep 30", "sleep 30"],
            json!({ "readyWhen": ["up"] }),
        ),
        "par-ready-writes" => (
            &["echo up; sleep 0.5; echo la\"\"ter", "sleep 0.6"],
            json!({ "readyWhen": ["up"], "streamOutput": true }),
        ),
        "par-ready-split" => (
            &[
                "echo api-up; sleep 1; echo late",
                "sleep 0.3; echo web-up; sleep 1; echo late",
            ],
            json!({ "readyWhen": ["api-up", "web-up"] }),
        ),
        "par-early" => (&["echo a"], json!({ "readyWhen": ["never", "a"] })),
        // Printed by a grandchild after the command exits non-zero
        "par-ready-after-exit" => (
            &["(sleep 0.2; echo READY) & exit 1"],
            json!({ "readyWhen": ["READY"] }),
        ),
        "par-tail-after-sibling-ready" => (
            &[
                "(sleep 0.4; echo TAIL) & exit 1",
                "sleep 0.2; echo READY; sleep 1",
            ],
            json!({ "readyWhen": ["READY"] }),
        ),
        "par-ready-after-sibling-ready" => (
            &[
                "(sleep 0.4; echo READY) & exit 1",
                "sleep 0.2; echo READY; sleep 1",
            ],
            json!({ "readyWhen": ["READY"] }),
        ),
        "par-styled" => (
            &["echo a; echo; echo b", "true"],
            json!({ "styles": [{ "prefix": "api" }, {}] }),
        ),
        "par-colored" => (
            &["echo a", "true"],
            json!({ "styles": [{ "color": "green" }, { "color": "red" }] }),
        ),
        "prefixed" => (
            &["echo hi; echo there >&2"],
            json!({ "parallel": false, "streamOutput": true }),
        ),
        "prefixed-early" => (
            &["echo a"],
            json!({ "readyWhen": ["never"], "streamOutput": true }),
        ),
        _ => return None,
    };
    let mut plan = json!({
        "kind": "commands",
        "commands": commands,
        "headers": vec!["> header\r\n\r\n"; commands.len()],
        "cwd": std::env::temp_dir(),
        "env": { "PATH": "/usr/bin:/bin" },
        "streamOutput": false,
        "parallel": true,
    });
    plan.as_object_mut()
        .unwrap()
        .extend(extra.as_object().unwrap().clone());
    Some(plan)
}

/// The fork message of a `fork*` task. `fork-deaf`'s is more than a
/// socket buffer holds
fn fork_message(id: &str) -> String {
    let pad = match id {
        "fork-deaf" => format!(r#","pad":"{}""#, "x".repeat(1 << 20)),
        _ => String::new(),
    };
    format!(r#"{{"run":1{pad},"overrides":{{"__overrides_unparsed__":[]}}}}"#)
}

/// The forked executor of `fork*` tasks, by project: `fork` runs `FORKED`,
/// `fork-streamed` streams it, `fork-prefixed` prefixes it, `fork-pty*` run
/// on a pty and `*-direct*` write their own output; the rest are named for
/// what goes wrong
fn fork_argv(ids: &[&str]) -> Vec<String> {
    if ids.iter().any(|id| id.ends_with("-missing")) {
        return vec!["/nonexistent/node".into()];
    }
    let script = format!(
        r#"case "$NX_TASK_TARGET_PROJECT" in
            fork-pty) {FORKED_ON_PTY} ;;
            fork-pty-interrupted) read -r line <&3; echo '{{"custom":2}}' >&3; kill -INT $$ ;;
            fork-garbled) echo nope >&3 ;;
            fork-deaf) exit 0 ;;
            # Keeps the channel and stdout open past the exit
            fork-lingering) (sleep 2; echo late) & exit 0 ;;
            *-direct-unwritten) read -r line <&3; exit 3 ;;
            *-direct-killed) read -r line <&3; kill -TERM $$ ;;
            *-direct*) {DIRECT} ;;
            *) {FORKED} ;;
        esac"#
    );
    ["/bin/sh", "-c", &script].map(String::from).to_vec()
}

fn task_ids(payload: &Value) -> Vec<String> {
    let as_ids = |v: &Value| v.as_str().map(String::from);
    if let Some(ids) = payload.get("taskIds").and_then(Value::as_array) {
        return ids.iter().filter_map(as_ids).collect();
    }
    if let Some(id) = payload.get("taskId").and_then(as_ids) {
        return vec![id];
    }
    if let Some(id) = payload
        .get("result")
        .and_then(|r| r.get("taskId"))
        .and_then(as_ids)
    {
        return vec![id];
    }
    payload
        .get("results")
        .or_else(|| payload.get("hashes"))
        .and_then(Value::as_array)
        .map(|results| {
            results
                .iter()
                .filter_map(|r| r.get("taskId").and_then(as_ids))
                .collect()
        })
        .unwrap_or_default()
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

/// Hands each `info!`, `warn!` and `error!` to the host of this thread's orchestrator
struct HostLogs;

impl<S: tracing::Subscriber> tracing_subscriber::Layer<S> for HostLogs {
    fn on_event(&self, event: &tracing::Event<'_>, _: tracing_subscriber::layer::Context<'_, S>) {
        let level = *event.metadata().level();
        if level > tracing::Level::INFO {
            return;
        }
        let mut message = String::new();
        event.record(
            &mut |field: &tracing::field::Field, value: &dyn std::fmt::Debug| {
                if field.name() == "message" {
                    message = format!("{value:?}");
                }
            },
        );
        LOGGING_TO.with(|host| {
            if let Some(host) = host.borrow().upgrade() {
                host.logged(level, &message);
            }
        });
    }
}

/// Gives this thread a subscriber for `HostLogs`, under any `Traced` sets
fn hear_logs() {
    use tracing_subscriber::prelude::*;
    thread_local! {
        // The logger's own subscriber is the global one, even in tests
        static HEARING: tracing::subscriber::DefaultGuard =
            tracing::subscriber::set_default(tracing_subscriber::registry().with(HostLogs));
    }
    HEARING.with(|_| {});
}

/// Logs the orchestrator traces from now on reach `host`
fn log_to(host: &Rc<FakeHost>) {
    hear_logs();
    LOGGING_TO.with(|to| *to.borrow_mut() = Rc::downgrade(host));
}

/// A JS handle that logs what it hears as `continuousOutput` calls
struct HostJsHandle(Rc<FakeHost>, String);

impl JsHandle for HostJsHandle {
    fn output(&self, output: &str, is_command_header: bool) -> LocalBoxFuture<'_, ()> {
        let payload =
            json!({ "taskId": self.1, "output": output, "isCommandHeader": is_command_header });
        self.0
            .call("continuousOutput", payload)
            .map(|_| ())
            .boxed_local()
    }

    fn exit(&self, code: i32, terminal_output: &str) -> LocalBoxFuture<'_, ()> {
        let payload = json!({
            "taskId": self.1,
            "exit": { "code": code, "terminalOutput": terminal_output },
        });
        self.0
            .call("continuousOutput", payload)
            .map(|_| ())
            .boxed_local()
    }
}

fn js_handle(host: &Rc<FakeHost>, id: &str) -> Option<Rc<dyn JsHandle>> {
    Some(Rc::new(HostJsHandle(Rc::clone(host), id.into())))
}

impl Host for FakeHost {
    // Recorded as the host calls they were
    fn task_process_started(
        &self,
        update: TaskPidUpdate,
    ) -> LocalBoxFuture<'_, anyhow::Result<()>> {
        let payload = json!({ "taskId": update.task_id, "pid": update.pid });
        self.call("taskProcessStarted", payload)
            .map_ok(|_| ())
            .boxed_local()
    }

    fn task_inputs(&self, info: TaskInputInfo) -> LocalBoxFuture<'_, anyhow::Result<()>> {
        let payload = json!({ "taskId": info.task_id, "inputs": info.inputs });
        self.call("taskInputs", payload)
            .map_ok(|_| ())
            .boxed_local()
    }

    fn task_outputs(&self, update: TaskOutputsUpdate) -> LocalBoxFuture<'_, anyhow::Result<()>> {
        let payload = json!({ "taskId": update.task_id, "outputs": update.outputs });
        self.call("taskOutputs", payload)
            .map_ok(|_| ())
            .boxed_local()
    }

    // Statuses reach the log through the fake TUI, which sets them too
    fn summary_statuses<'a>(
        &'a self,
        _statuses: &'a [StatusUpdate],
    ) -> LocalBoxFuture<'a, anyhow::Result<()>> {
        futures::future::ok(()).boxed_local()
    }

    // Recorded as the host calls these were before Rust wrote the terminal
    fn terminal(&self, entry: Entry<'_>) {
        let (kind, payload) = match entry {
            Entry::TaskOutput { chunk, stderr } => {
                if let Some(text) = self.panicking_chunk
                    && chunk.contains(text)
                {
                    panic!("wrote {text}");
                }
                if let Some((text, hook)) = &self.chunk_hook
                    && chunk.contains(text)
                    && let Some(hook) = hook.borrow().as_ref()
                {
                    hook();
                }
                (
                    "writeTaskOutput",
                    json!({ "chunk": chunk, "stderr": stderr }),
                )
            }
            Entry::External { chunk } => ("noteExternalWrite", json!({ "chunk": chunk })),
            Entry::BatchStart {
                executor,
                count,
                command,
            } => (
                "batchStart",
                json!({ "executor": executor, "count": count, "command": command }),
            ),
            Entry::BatchFold {
                label,
                worst,
                grouping,
                log,
                trailer,
                redirects,
            } => {
                use std::io::Read;
                let log = log.map(|mut file| {
                    let mut text = String::new();
                    file.0.read_to_string(&mut text).unwrap();
                    json!(text)
                });
                (
                    "batchFold",
                    json!({
                        "label": label,
                        "worst": worst,
                        "grouping": grouping,
                        "log": log,
                        "trailer": trailer,
                        "redirects": redirects,
                    }),
                )
            }
        };
        self.record(kind, payload);
    }

    fn call(
        &self,
        kind: &'static str,
        payload: Value,
    ) -> LocalBoxFuture<'_, anyhow::Result<Value>> {
        // Recorded a task at a time, as before the prints were batched
        if kind == "printTaskTerminalOutput"
            && let Some(outputs) = payload.get("outputs").and_then(Value::as_array).cloned()
        {
            return async move {
                for output in outputs {
                    self.call(kind, output).await?;
                }
                Ok(Value::Null)
            }
            .boxed_local();
        }
        async move {
            let ids = task_ids(&payload);
            self.calls
                .borrow_mut()
                .push((kind.to_string(), payload.clone()));
            // A handle's exit comes on its output's channel
            let logged = if kind == "continuousOutput" && payload.get("exit").is_some() {
                "continuousExit"
            } else {
                kind
            };
            self.log
                .borrow_mut()
                .push(format!("{logged} {}", ids.join(",")));
            if let Some(events) = &self.events {
                events
                    .lock()
                    .unwrap()
                    .push(format!("{logged} {}", ids.join(",")));
            }
            if let Some((_, delay)) = self.slow_calls.iter().find(|(k, _)| *k == kind) {
                tokio::time::sleep(*delay).await;
            }
            if self.failing_calls.contains(&kind) {
                anyhow::bail!("{kind} failed");
            }
            // A `*-bad` task fails any call it is part of, as a throwing hook would
            let bad = |prefix: &str| ids.iter().find(|id| id.starts_with(prefix));
            if let Some(id) = bad("schedule-bad").filter(|_| kind == "scheduleTasks") {
                anyhow::bail!("Scheduling {id} failed");
            }
            let each = |value: &dyn Fn(&str) -> Value| {
                Value::Object(ids.iter().map(|id| (id.clone(), value(id))).collect())
            };
            Ok(match kind {
                "init" => json!({
                    "remoteCache": match (&self.remote_hits, &self.http) {
                        (Some(_), _) => json!("js"),
                        (None, Some(_)) => json!("http"),
                        (None, None) => Value::Null,
                    },
                }),
                "remoteCacheRetrieve" => {
                    let remote = self.remote_hits.as_ref().expect("a remote cache");
                    let hash = payload["hash"].as_str().unwrap();
                    self.remote_calls
                        .borrow_mut()
                        .push(format!("retrieve {hash}"));
                    if hash.starts_with("h-err") {
                        return Ok(json!({ "error": format!("{hash} is down") }));
                    }
                    let hit = remote.get(hash).map(|(code, output)| {
                        json!({ "code": code, "terminalOutput": output, "outputsPath": "" })
                    });
                    json!({ "hit": hit })
                }
                "remoteCacheStore" => {
                    let hash = payload["hash"].as_str().unwrap();
                    self.remote_calls.borrow_mut().push(format!("store {hash}"));
                    json!({})
                }
                "hashTasks" => {
                    let (bad, ok): (Vec<&String>, Vec<&String>) =
                        ids.iter().partition(|id| id.starts_with("custom-bad"));
                    let mut hashes = serde_json::Map::new();
                    for id in ok {
                        let hash = format!("js-{id}");
                        self.task_hashes
                            .borrow_mut()
                            .insert(id.clone(), hash.clone());
                        hashes.insert(id.clone(), json!(hash));
                    }
                    let errors: serde_json::Map<_, _> = bad
                        .into_iter()
                        .map(|id| (id.clone(), json!(format!("Hashing {id} failed"))))
                        .collect();
                    json!({ "hashes": hashes, "errors": errors })
                }
                "setTaskHashes" => {
                    let hashes = payload["hashes"].as_array().unwrap();
                    for hash in hashes {
                        self.task_hashes.borrow_mut().insert(
                            hash["taskId"].as_str().unwrap().to_string(),
                            hash["value"].as_str().unwrap().to_string(),
                        );
                    }
                    self.set_hashes.borrow_mut().extend(hashes.iter().cloned());
                    Value::Null
                }
                "forkJson" if payload["key"] == "projectGraph" => json!(r#"{"p":1}"#),
                "forkJson" if payload["key"] == "taskGraph" => fork_graph(
                    r#"{"tasks":{"a":{"id":"a","own":1},"b":{"id":"b","own":1}}}"#,
                    &self.fork_graph_tasks,
                    json!({ "own": 1 }),
                ),
                "forkJson" if self.batch_worker.is_some() => fork_graph(
                    r#"{"g":1,"tasks":{"a":{"id":"a"},"b":{"id":"b"}}}"#,
                    &self.fork_graph_tasks,
                    json!({}),
                ),
                "forkJson" => json!(r#"{"g":1}"#),
                "continuousOutput" => {
                    tokio::time::sleep(self.chunk_delay).await;
                    Value::Null
                }
                "postRunSteps" => {
                    self.post_runs.borrow_mut().push(payload.clone());
                    tokio::time::sleep(self.post_run_delay).await;
                    self.log
                        .borrow_mut()
                        .push(format!("postRunSteps-done {}", ids.join(",")));
                    let errors: Vec<Value> = [("print-bad", "printTaskTerminalOutput"), ("end-bad", "endTasks")]
                        .into_iter()
                        .filter_map(|(prefix, kind)| {
                            let id = ids.iter().find(|id| id.contains(prefix))?;
                            Some(json!({ "kind": kind, "error": format!("Error: {kind} of {id} failed") }))
                        })
                        .collect();
                    json!({ "hookErrors": errors })
                }
                _ => Value::Null,
            })
        }
        .boxed_local()
    }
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

impl RunningTasks for FakeRunningTasks {
    fn running(&self, _: &[String]) -> anyhow::Result<Vec<String>> {
        Ok(vec![])
    }
    fn claim(&self, id: &str) -> anyhow::Result<()> {
        self.log("claimRow", id)
    }
    fn release(&self, id: &str) -> anyhow::Result<()> {
        self.log("releaseRow", id)
    }
    fn readiness(&self, _: &str) -> anyhow::Result<Option<TaskReadiness>> {
        Ok(None)
    }
    fn publish(&self, id: &str, _: TaskReadiness, _: Option<&str>) -> anyhow::Result<()> {
        self.log("publishReadiness", id)
    }
    fn ready_url(&self, _: &str) -> anyhow::Result<Option<String>> {
        Ok(None)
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

impl LifeCycle for FakeTui {
    fn start_command(&self, total: usize, _discrete: usize) -> Hook<'_> {
        self.hook(format!("startCommand {total}"))
    }

    fn command_failed(&self) {
        let _ = self.hook("endCommand false".into());
    }

    fn end_command<'a>(
        &'a self,
        _batch_logs: &'a [(String, String)],
        _ended: &'a mut Option<crate::native::tasks::life_cycles::CommandEnd>,
    ) -> Hook<'a> {
        async move {
            if self.0.tui {
                let summary = HostCalls(&*self.0).exit_summary().await;
                self.hook(format!("endCommand {}", summary.is_some()))
                    .await?;
            }
            Ok(())
        }
        .boxed_local()
    }

    fn start_tasks<'a>(&'a self, tasks: &'a [&'a Task], _group_id: usize, _now: f64) -> Hook<'a> {
        let ids: Vec<&str> = tasks.iter().map(|t| t.id.as_str()).collect();
        self.hook(format!("startTasks {}", ids.join(",")))
    }

    fn print_outputs<'a>(&'a self, outputs: &'a [Printed<'a>]) -> Hook<'a> {
        self.hook(Self::printed(outputs))
    }

    fn end_tasks<'a>(&'a self, ended: &'a TasksEnded<'a>) -> Hook<'a> {
        if !ended.shown.is_empty() {
            let _ = self.hook(Self::printed(ended.shown));
        }
        if ended.ended.is_empty() {
            return heard();
        }
        let ids: Vec<String> = ended
            .ended
            .iter()
            .map(|e| format!("{}={}", e.task.id, e.status.as_str()))
            .collect();
        self.hook(format!("endTasks {}", ids.join(",")))
    }

    fn set_task_statuses<'a>(&'a self, statuses: &'a [StatusUpdate]) -> Hook<'a> {
        self.set("setTaskStatuses", json!({ "statuses": statuses }))
    }

    fn set_task_readiness<'a>(&'a self, task_id: &'a str, status: TaskReadiness) -> Hook<'a> {
        let payload = json!({ "taskId": task_id, "status": status as u8 });
        self.set("setTaskReadiness", payload)
    }

    fn set_estimated_task_timings<'a>(&'a self, timings: &'a HashMap<String, f64>) -> Hook<'a> {
        self.set("setEstimatedTaskTimings", json!({ "timings": timings }))
    }
}

struct FakeDaemon(Rc<FakeHost>);

impl OutputsDaemon for FakeDaemon {
    fn outputs_match(
        &self,
        entries: Vec<TaskOutputs>,
    ) -> LocalBoxFuture<'static, anyhow::Result<Vec<bool>>> {
        let kept = entries.iter().map(|e| e.hash.starts_with("h-kept"));
        futures::future::ok(kept.collect()).boxed_local()
    }

    fn record_outputs(
        &self,
        entries: Vec<TaskOutputs>,
    ) -> LocalBoxFuture<'static, anyhow::Result<()>> {
        let hashes: Vec<&str> = entries.iter().map(|e| e.hash.as_str()).collect();
        let line = format!("daemonRecord {}", hashes.join(","));
        self.0.log.borrow_mut().push(line);
        self.0.recorded.borrow_mut().extend(entries);
        futures::future::ok(()).boxed_local()
    }
}

/// Runs `future` on a runtime like the orchestrator thread's
fn block_on<T>(future: impl std::future::Future<Output = T>) -> T {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .enable_io()
        .build()
        .unwrap();
    tokio::task::LocalSet::new().block_on(&runtime, future)
}

/// What `f` warned of through `logger_warn`, a line each
fn warned<T>(f: impl FnOnce() -> T) -> (T, Vec<String>) {
    use crate::native::terminal::{Piece, capture};
    let mut out = None;
    let pieces = capture::sent(|| out = Some(f()));
    let warned = pieces
        .into_iter()
        .filter_map(|p| match p {
            Piece::Text { text, stderr: true } => {
                Some(String::from_utf8_lossy(&text).trim_end().to_string())
            }
            _ => None,
        })
        .collect();
    (out.unwrap(), warned)
}

/// The `tracing` debug messages on this thread while its guard lives
#[derive(Clone, Default)]
struct Traced(Arc<Mutex<Vec<u8>>>);

impl Traced {
    fn capture(&self) -> tracing::subscriber::DefaultGuard {
        use tracing_subscriber::prelude::*;
        hear_logs();
        let traced = self.clone();
        tracing::subscriber::set_default(
            tracing_subscriber::fmt()
                .with_max_level(tracing::Level::DEBUG)
                .without_time()
                .with_level(false)
                .with_target(false)
                .with_ansi(false)
                .with_writer(move || traced.clone())
                .finish()
                .with(HostLogs),
        )
    }

    fn messages(&self) -> Vec<String> {
        let bytes = self.0.lock().unwrap();
        String::from_utf8_lossy(&bytes)
            .lines()
            .map(str::to_string)
            .collect()
    }
}

impl std::io::Write for Traced {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(buf);
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// What Rust printed to stderr through `log`
fn errors_logged(host: &FakeHost) -> Vec<String> {
    calls_of(host, "log")
        .iter()
        .filter(|c| c["error"] == true)
        .map(|c| c["message"].as_str().unwrap().to_string())
        .collect()
}

/// Where the `log` call with `message` falls in the host's log, which also
/// holds rows events
fn logged_at(host: &FakeHost, message: &str) -> usize {
    let nth = calls_of(host, "log")
        .iter()
        .position(|c| c["message"] == message)
        .unwrap_or_else(|| panic!("no \"{message}\" in {:#?}", host.calls.borrow()));
    let log = host.log.borrow();
    (0..log.len())
        .filter(|&i| log[i] == "log ")
        .nth(nth)
        .unwrap()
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

/// The exits JS handles heard: `{ taskId, code, terminalOutput }`
fn handle_exits(host: &FakeHost) -> Vec<Value> {
    calls_of(host, "continuousOutput")
        .into_iter()
        .filter_map(|c| {
            let exit = c.get("exit")?;
            Some(json!({
                "taskId": c["taskId"],
                "code": exit["code"],
                "terminalOutput": exit["terminalOutput"],
            }))
        })
        .collect()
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

/// Runs `serve-ready-on-start`, needed by `app`, until the run ends or fails
fn run_ready_on_start_server(host: FakeHost) -> (Rc<FakeHost>, anyhow::Result<()>) {
    let (host, o) = orchestrator(
        host,
        Arc::default(),
        false,
        false,
        &[
            ("serve-ready-on-start", NONE),
            ("app", &["~serve-ready-on-start"]),
        ],
        1,
        false,
    );
    let result = block_on(async {
        o.init().await.unwrap();
        let result = tokio::time::timeout(Duration::from_secs(10), o.run_loops(1, 1))
            .await
            .expect("the run finishes");
        match &result {
            Ok(()) => o.cleanup().await.unwrap(),
            // `run` fails without a cleanup, so the server's run must end itself
            Err(_) => {
                let runs: Vec<_> = o.continuous.runs();
                tokio::time::timeout(Duration::from_secs(3), futures::future::join_all(runs))
                    .await
                    .expect("its run ends");
            }
        }
        result
    });
    (host, result)
}

/// Runs `serve`, whose target's `readyWhen` is `ready_when`, under a
/// two-second task; then `during`, then a stop
fn run_probed_server(
    mut host: FakeHost,
    ready_when: Value,
    during: impl AsyncFnOnce(&Rc<FakeHost>, &Rc<Orchestrator>),
) -> Rc<FakeHost> {
    host.ready_whens = HashMap::from([("serve".to_string(), ready_when)]);
    run_server(host, during)
}

/// Runs `serve` under a two-second task; then `during`, then a stop
fn run_server(
    host: FakeHost,
    during: impl AsyncFnOnce(&Rc<FakeHost>, &Rc<Orchestrator>),
) -> Rc<FakeHost> {
    let (host, o) = orchestrator(
        host,
        Arc::default(),
        false,
        false,
        &[("serve", NONE), ("slowest", &["~serve"])],
        1,
        false,
    );
    block_on(async {
        o.init().await.unwrap();
        o.run_loops(1, 1).await.unwrap();
        during(&host, &o).await;
        o.request_stop();
        o.cleanup().await.unwrap();
    });
    host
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

/// `serve` printed nothing: its command never ran
fn assert_never_started(host: &FakeHost) {
    let calls = format!("{:?}", host.calls.borrow());
    assert!(!calls.contains("serving"), "{calls}");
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

#[test]
fn rust_resolves_and_probes_the_ready_when_of_a_server_it_plans() {
    let workspace = tempfile::tempdir().unwrap();
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let host = planned_server(
        workspace.path(),
        json!({ "port": port, "host": "127.0.0.1", "interval": 20 }),
        SERVING,
    );
    let host = run_server(host, async |host, _| {
        logged(host, "publishReadiness serve").await
    });
    assert_eq!(
        calls_of(&host, "setTaskReadiness"),
        [
            json!({ "taskId": "serve", "status": 0 }),
            json!({ "taskId": "serve", "status": 1 })
        ]
    );
}

/// `serve`, waited or not, whose producer may report a URL, and whose wait fails
fn waiting_on_a_url_producer(
    workspace: &std::path::Path,
    ready_when: Value,
    waited: bool,
) -> Rc<FakeHost> {
    let host = FakeHost {
        waited_producers: HashSet::from_iter(waited.then(|| "serve".to_string())),
        ready_producers: HashMap::from([("serve".to_string(), vec!["elsewhere".to_string()])]),
        ready_url_producers: HashSet::from(["elsewhere".to_string()]),
        producer_ready_whens: unread_producer("elsewhere", "The wait was reached."),
        ..planned_server(workspace, ready_when, SERVING)
    };
    run_server(host, async |_, _| {})
}

/// `serve` failed as Rust cannot run it as JS would, without asking JS
fn assert_cannot_run(host: &FakeHost, reason: &str) {
    let [printed] = calls_of(host, "printTaskTerminalOutput")
        .try_into()
        .unwrap();
    assert_eq!(
        printed["terminalOutput"],
        cannot_run_message("serve", reason)
    );
}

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

/// `serve` alone in the graph, so it is the last task and gets a pty
fn run_server_on_pty(host: FakeHost) -> Rc<FakeHost> {
    let _real_pty = crate::native::pseudo_terminal::pseudo_terminal::lock_real_pty();
    let (host, o) = orchestrator_with(
        host,
        Arc::default(),
        false,
        false,
        &[("serve", NONE)],
        1,
        false,
        |config, _| config.pty_supported = true,
    );
    block_on(async {
        o.init().await.unwrap();
        o.run_loops(1, 1).await.unwrap();
        logged(&host, "publishReadiness serve").await;
        o.request_stop();
        o.cleanup().await.unwrap();
    });
    host
}

/// Runs `serve` alone as the initiating task, so the run lasts until it
/// exits, with `during` alongside
fn run_initiating_server(
    host: FakeHost,
    pty: bool,
    during: impl AsyncFnOnce(&Rc<FakeHost>, &Rc<Orchestrator>),
) -> Rc<FakeHost> {
    let _real_pty = pty.then(crate::native::pseudo_terminal::pseudo_terminal::lock_real_pty);
    let (host, o) = orchestrator_with(
        host,
        Arc::default(),
        false,
        false,
        &[("serve", NONE)],
        1,
        false,
        |config, _| {
            config.initiating_task_ids.insert("serve".into());
            config.pty_supported = pty;
        },
    );
    block_on(async {
        o.init().await.unwrap();
        let run = tokio::time::timeout(Duration::from_secs(10), o.run_loops(1, 1));
        let (ran, ()) = tokio::join!(run, during(&host, &o));
        ran.unwrap_or_else(|_| panic!("{:#?}", host.log.borrow()))
            .unwrap();
        o.request_stop();
        o.cleanup().await.unwrap();
    });
    host
}

/// Starts `serve` for a JS handle, as `startContinuousTask` does, runs
/// `during`, then waits until its exit is handled
fn run_handled_server(
    host: FakeHost,
    during: impl AsyncFnOnce(&Rc<FakeHost>, &Rc<Orchestrator>, TaskIdx),
) -> Rc<FakeHost> {
    let (host, o) = orchestrator(
        host,
        Arc::default(),
        false,
        false,
        &[("serve", NONE)],
        1,
        false,
    );
    block_on(async {
        o.init().await.unwrap();
        let serve = o.task_idx("serve").unwrap();
        // As `runContinuousTasks` does first
        o.processor.process_tasks(&[serve]);
        o.start_continuous_task(serve, 0, js_handle(&host, "serve"))
            .await
            .unwrap();
        during(&host, &o, serve).await;
        let exit = o.continuous_task_exit_handled(serve);
        tokio::time::timeout(Duration::from_secs(10), exit)
            .await
            .unwrap_or_else(|_| panic!("{:#?}", host.log.borrow()));
    });
    host
}

fn output_chunks(host: &FakeHost) -> Vec<(String, bool)> {
    calls_of(host, "continuousOutput")
        .iter()
        .filter(|c| c.get("exit").is_none())
        .map(|c| {
            assert_eq!(c["taskId"], "serve");
            (
                c["output"].as_str().unwrap().to_string(),
                c["isCommandHeader"] == true,
            )
        })
        .collect()
}

/// Stops on the server's logged command, which lands just before its probe
/// spawns. `in_flight` stops at the next yield instead, once the probe is
/// registered but before it first polls.
fn stop_a_server_around_its_probe(in_flight: bool) {
    let workspace = tempfile::tempdir().unwrap();
    let mut host = planned_server(workspace.path(), json!({ "port": 4999 }), SERVING);
    let id = "serve-streamed-here".to_string();
    host.run_commands_options = HashMap::from([(
        id.clone(),
        format!(r#"{{ "overrides": {{ "__overrides_unparsed__": [] }}, "options": {SERVING} }}"#),
    )]);
    let inputs = host.ready_when_inputs.remove("serve").unwrap();
    host.ready_when_inputs.insert(id.clone(), inputs);
    let stop = ChunkHook::default();
    host.chunk_hook = Some(("nx run serve-streamed-here", Rc::clone(&stop)));
    let (host, o) = orchestrator(
        host,
        Arc::default(),
        false,
        false,
        &[("serve-streamed-here", NONE)],
        1,
        false,
    );
    block_on(async {
        o.init().await.unwrap();
        let cleanup = Rc::new(RefCell::new(None));
        let stopping = Rc::clone(&o);
        let spawned = Rc::clone(&cleanup);
        *stop.borrow_mut() = Some(Box::new(move || {
            if in_flight {
                let this = Rc::clone(&stopping);
                *spawned.borrow_mut() = Some(stopping.background.spawn(async move {
                    this.request_stop();
                    this.cleanup().await.unwrap();
                }));
            } else {
                stopping.request_stop();
            }
        }));
        let this = Rc::clone(&o);
        // As napi's `run` cleans up on a stop while the loops still run
        let loops = o
            .background
            .spawn(async move { this.run_loops(1, 1).await });
        logged(&host, "writeTaskOutput ").await;
        let spawned = cleanup.borrow_mut().take();
        match spawned {
            Some(cleanup) => cleanup.await.unwrap(),
            None => o.cleanup().await.unwrap(),
        }
        let _ = loops.await;
    });
    let log = host.log.borrow();
    assert!(!log.contains(&format!("setTaskReadiness {id}")), "{log:#?}");
}

/// Rows in which another process runs `serve`, which is ready
/// A row another process holds for `serve`, at this readiness
struct ServeElsewhere(TaskReadiness);

impl RunningTasks for ServeElsewhere {
    fn running(&self, ids: &[String]) -> anyhow::Result<Vec<String>> {
        Ok(ids.iter().filter(|id| *id == "serve").cloned().collect())
    }
    fn claim(&self, _: &str) -> anyhow::Result<()> {
        Ok(())
    }
    fn release(&self, _: &str) -> anyhow::Result<()> {
        Ok(())
    }
    fn readiness(&self, _: &str) -> anyhow::Result<Option<TaskReadiness>> {
        Ok(Some(self.0))
    }
    fn publish(&self, _: &str, _: TaskReadiness, _: Option<&str>) -> anyhow::Result<()> {
        Ok(())
    }
    fn ready_url(&self, _: &str) -> anyhow::Result<Option<String>> {
        Ok(None)
    }
}

const WAITING_ELSEWHERE: &str = "Waiting for serve in another nx process";

async fn logged_message(host: &FakeHost, message: &str) {
    let found = tokio::time::timeout(Duration::from_secs(5), async {
        while !calls_of(host, "log")
            .iter()
            .any(|c| c["message"] == message)
        {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await;
    assert!(
        found.is_ok(),
        "no \"{message}\" in {:#?}",
        host.calls.borrow()
    );
}

/// Rows where another process runs `serve` while the flag is set, and how
/// many times they were read
struct ServeElsewhereWhile(Rc<Cell<bool>>, Rc<Cell<usize>>);

impl RunningTasks for ServeElsewhereWhile {
    fn running(&self, ids: &[String]) -> anyhow::Result<Vec<String>> {
        self.1.set(self.1.get() + 1);
        let running = self.0.get();
        Ok(ids
            .iter()
            .filter(|id| running && *id == "serve")
            .cloned()
            .collect())
    }
    fn claim(&self, _: &str) -> anyhow::Result<()> {
        Ok(())
    }
    fn release(&self, _: &str) -> anyhow::Result<()> {
        Ok(())
    }
    fn readiness(&self, _: &str) -> anyhow::Result<Option<TaskReadiness>> {
        Ok(Some(TaskReadiness::Ready))
    }
    fn publish(&self, _: &str, _: TaskReadiness, _: Option<&str>) -> anyhow::Result<()> {
        Ok(())
    }
    fn ready_url(&self, _: &str) -> anyhow::Result<Option<String>> {
        Ok(None)
    }
}

fn served_elsewhere(workspace: &std::path::Path, running: &Rc<Cell<bool>>) -> FakeHost {
    FakeHost {
        running_tasks: RefCell::new(Some(Box::new(ServeElsewhereWhile(
            Rc::clone(running),
            Rc::default(),
        )))),
        ..planned_server(workspace, json!({ "port": 4999 }), SERVING)
    }
}

/// Rows in which another process runs `serve` while the next read says so;
/// a read past the queue fails
struct ServeElsewhereReads(Rc<RefCell<std::collections::VecDeque<bool>>>);

impl RunningTasks for ServeElsewhereReads {
    fn running(&self, ids: &[String]) -> anyhow::Result<Vec<String>> {
        match self.0.borrow_mut().pop_front() {
            Some(true) => Ok(ids.iter().filter(|id| *id == "serve").cloned().collect()),
            Some(false) => Ok(vec![]),
            None => anyhow::bail!("database is locked"),
        }
    }
    fn claim(&self, _: &str) -> anyhow::Result<()> {
        Ok(())
    }
    fn release(&self, _: &str) -> anyhow::Result<()> {
        Ok(())
    }
    fn readiness(&self, _: &str) -> anyhow::Result<Option<TaskReadiness>> {
        Ok(Some(TaskReadiness::Ready))
    }
    fn publish(&self, _: &str, _: TaskReadiness, _: Option<&str>) -> anyhow::Result<()> {
        Ok(())
    }
    fn ready_url(&self, _: &str) -> anyhow::Result<Option<String>> {
        Ok(None)
    }
}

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

/// What a batch rendered: `{ fold }` or `{ print }`, in order
fn renders(host: &FakeHost) -> Vec<Value> {
    assert!(calls_of(host, "writeTaskOutput").is_empty());
    host.calls
        .borrow()
        .iter()
        .filter_map(|(kind, payload)| match kind.as_str() {
            "batchFold" => Some(json!({ "fold": payload })),
            "printTaskTerminalOutput" => Some(json!({ "print": payload })),
            _ => None,
        })
        .collect()
}

fn grouped_batch(tasks: &[(&str, &[&str])]) -> (Rc<FakeHost>, Rc<Orchestrator>) {
    let host = FakeHost {
        configure: Some(|c| c.group_batch_output = true),
        ..Default::default()
    };
    orchestrator(host, Arc::default(), false, false, tasks, 1, false)
}

fn ended(message: Option<&str>, error: Option<&str>, capture: &std::path::Path) -> BatchEnd {
    BatchEnd {
        message: message.map(String::from),
        error: error.map(String::from),
        captured_output_path: Some(capture.to_string_lossy().into_owned()),
    }
}

const REPORTS: &str = r#"
    read -r line <&3
    case "$line" in '{"type":0'*) ;; *) exit 9 ;; esac
    echo out; echo err >&2
    echo '{"type":1,"task":"a","result":{"success":true}}' >&3
    echo '{"custom":1}' >&3
    echo '{"cmd":"NODE_HANDLE_ACK"}' >&3
    echo '{"type":2,"results":{"a":{"success":true}}}' >&3
    cat <&3 >/dev/null
    echo after
"#;

#[test]
fn a_batch_worker_reports_over_its_channel_and_its_output_is_captured() {
    let dir = assert_fs::TempDir::new().unwrap();
    let capture = dir.path().join("batchOutputs/exec-1.log");
    let (host, o) = orchestrator(
        FakeHost::default(),
        Arc::default(),
        false,
        false,
        &[("a", NONE)],
        1,
        false,
    );
    block_on(async {
        let end = o
            .fork_batch_worker(&batch_of(&[0]), worker(REPORTS, Some(&capture)))
            .await;
        assert_eq!(end.error, None);
        assert_eq!(
            end.message.as_deref(),
            Some(r#"{"type":2,"results":{"a":{"success":true}}}"#)
        );
        assert_eq!(end.captured_output_path.as_deref(), capture.to_str());
        // Disconnected, the worker ends, and is reaped
        until(|| o.launcher.batch_pids().is_empty()).await;
        // The watcher read its pipes to the end
        until(|| Rc::strong_count(&o) == 1).await;
    });
    let captured = std::fs::read_to_string(&capture).unwrap();
    assert!(
        captured.contains("out\n") && captured.contains("err\n"),
        "{captured}"
    );
    // Dropped once the results are in
    assert!(!captured.contains("after"), "{captured}");
    assert_eq!(
        calls_of(&host, "setTaskStatuses"),
        [json!({ "statuses": [{ "taskId": "a", "status": "success", "display": null }] })]
    );
    assert_eq!(
        calls_of(&host, "sendToParent"),
        [json!({ "message": r#"{"custom":1}"# })]
    );
    assert!(calls_of(&host, "writeTaskOutput").is_empty());
    assert!(o.config.live_pids.lock().unwrap().is_empty());
}

/// A project graph where each task's target runs `executor`
pub(super) fn project_graph<'a>(
    tasks: impl IntoIterator<Item = (&'a Task, Option<String>)>,
) -> ProjectGraph {
    let mut graph = ProjectGraph::default();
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

#[test]
fn a_shared_task_s_panic_comes_before_its_awaiters() {
    let (_, o) = orchestrator(
        FakeHost::default(),
        Arc::default(),
        false,
        false,
        &[("a", NONE)],
        1,
        false,
    );
    block_on(async {
        let shared = o.background.shared(async { panic!("boom") });
        o.background.spawn(shared.clone());
        o.background.spawn(shared);
        tokio::time::timeout(Duration::from_secs(5), o.stopped())
            .await
            .unwrap();
        o.background.reap();
    });
    assert_eq!(o.background.panic().as_deref(), Some("boom"));
}

#[test]
fn a_job_reports_the_panic_of_a_task_it_awaited() {
    let (_, o) = orchestrator(
        FakeHost::default(),
        Arc::default(),
        false,
        false,
        &[("a", NONE)],
        1,
        false,
    );
    let message = block_on(async {
        let shared = o.background.shared(async { panic!("boom") });
        let awaited = tokio::task::spawn_local(shared).await.unwrap_err();
        o.background
            .job_panicked(super::panic_message(&*awaited.into_panic()))
    });
    assert_eq!(message, "boom");
    assert_eq!(o.background.panic().as_deref(), Some("boom"));
    assert!(o.stop_requested());
}

#[test]
fn a_job_s_own_panic_is_recorded() {
    let (_, o) = orchestrator(
        FakeHost::default(),
        Arc::default(),
        false,
        false,
        &[("a", NONE)],
        1,
        false,
    );
    assert_eq!(o.background.job_panicked("in the job".into()), "in the job");
    assert_eq!(o.background.panic().as_deref(), Some("in the job"));
    assert!(o.stop_requested());
    // A later job reports its own panic; `run()` keeps the first
    assert_eq!(o.background.job_panicked("in another".into()), "in another");
    assert_eq!(o.background.panic().as_deref(), Some("in the job"));
}

#[test]
fn a_panic_outside_a_run_requests_a_stop() {
    let (_, o) = orchestrator(
        FakeHost::default(),
        Arc::default(),
        false,
        false,
        &[("a", NONE)],
        1,
        false,
    );
    block_on(async {
        o.background.spawn(async { panic!("after the run") });
        tokio::time::timeout(Duration::from_secs(5), o.stopped())
            .await
            .unwrap();
    });
    assert_eq!(o.background.panic().as_deref(), Some("after the run"));
}
