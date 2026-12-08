use std::cell::{Cell, RefCell};
use std::collections::{HashMap, HashSet};
use std::rc::Rc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures::future::LocalBoxFuture;
use futures::{FutureExt, TryFutureExt};
use serde_json::{Value, json};

use super::super::graph::TaskIdx;
use super::super::graph::{IndexedTaskGraph, OrchestratorTask, OrchestratorTaskGraph};
use super::super::hashing::{PartialHash, TaskHashing};
use super::super::host::{BatchEnd, BatchFork, Host, TaskResult, TaskStatus};
use super::super::ready_when;
use super::super::terminal::{Entry, LogLevel};
use super::{
    EstimatesSource, ForkPlan, LocalCache, Orchestrator, OrchestratorConfig, ProcessEnv,
    ProducerWait, ReadyWait, ReadyWhenInputs, RemoteCache, RemoteCacheSource, TaskPlan, TaskRows,
    TaskStatic, cannot_run_message,
};
use crate::native::cache::cache::{CacheRestore, CachedOutputs, CachedResult};
use crate::native::db::initialize::initialize_db;
use crate::native::tasks::js_value::JsValue;
use crate::native::tasks::running_tasks_service::{RunningTasksService, TaskReadiness};
use crate::native::tasks::task_invocation_tracker::TaskInvocationTracker;
use crate::native::tasks::task_io::{TaskInputInfo, TaskPidUpdate};
use crate::native::tasks::types::{TaskGraphEdge, TaskTarget};
use crate::native::workspace::outputs_tracking::OutputFile;
use napi::Either;
use napi::bindgen_prelude::External;

/// Holds `hits` by hash, `(code, terminal output)`, and records each write
#[derive(Default)]
struct FakeCache {
    /// The cache directory, `cache` unless set
    directory: Option<String>,
    hits: HashMap<String, (i16, String)>,
    puts: Mutex<Vec<String>>,
    put_delay: Duration,
    /// Shared with the host, to order writes among host calls
    events: Option<Arc<Mutex<Vec<String>>>>,
    apply_delay: Duration,
    applying: AtomicUsize,
    most_applying: AtomicUsize,
}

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
        Ok(hashes
            .iter()
            .map(|h| {
                self.hits.get(h).map(|(code, output)| CachedResult {
                    code: *code,
                    terminal_output: Some(output.clone()),
                    outputs_path: String::new(),
                    size: None,
                })
            })
            .collect())
    }

    fn restore(&self, entries: Vec<CacheRestore>) -> anyhow::Result<Vec<Option<Vec<OutputFile>>>> {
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
        self.puts.lock().unwrap().push(hash);
        Ok(CachedOutputs {
            expanded_outputs: vec![],
            files: vec![],
            outputs_below_a_link: vec![],
        })
    }
}

type ChunkHook = Rc<RefCell<Option<Box<dyn Fn()>>>>;

/// Answers as `NativeTaskOrchestrator` does for tasks Rust runs itself, and
/// logs each call as `<kind> <task ids>`

#[derive(Default)]
struct FakeHost {
    log: RefCell<Vec<String>>,
    post_run_delay: Duration,
    /// The remote cache's entries by task id, `(code, terminal output)`
    remote_hits: Option<HashMap<String, (i32, String)>>,
    /// The daemon says the outputs of tasks named `kept*` are on disk
    daemon: bool,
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
    /// What `startBatch` answers
    batch_start: Value,
    continuous_output_delay: Duration,
    /// How long each `continuousOutput` takes
    chunk_delay: Duration,
    /// Given to the orchestrator
    tracker: RefCell<Option<TaskInvocationTracker>>,
    life_cycles: Option<super::super::life_cycles::LifeCycles>,
    /// Given to the orchestrator in place of `FakeRows`
    rows: RefCell<Option<Box<dyn TaskRows>>>,
    /// Each server target's `readyWhen`
    ready_whens: HashMap<String, Value>,
    ready_signal_socket: Option<Result<String, String>>,
    /// The workspace root and `process.env`, for task envs
    workspace: Option<std::path::PathBuf>,
    process_env: HashMap<String, String>,
    /// Changes the config after the rest is set
    configure: Option<fn(&mut OrchestratorConfig)>,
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
    /// Each forked task's `forkMessage`, and what forks run
    fork_messages: HashMap<String, String>,
    /// `getExecutorNameForTask` per task, where the id doesn't say
    executor_names: HashMap<String, Result<Option<String>, String>>,
    ready_when_inputs: HashMap<String, Arc<ReadyWhenInputs>>,
    ready_producers: HashMap<String, Vec<String>>,
    probed_producers: HashMap<String, Vec<String>>,
    ready_url_producers: HashSet<String>,
    waited_producers: HashSet<String>,
    producer_waits: HashMap<String, ProducerWait>,
    fork_argv: Vec<String>,
}

/// Hashes `id` as `p-{id}`, and keeps the envs it was given
#[derive(Default)]
struct FakeHashing {
    envs: Mutex<HashMap<String, HashMap<String, String>>>,
}

impl TaskHashing for FakeHashing {
    fn hash(
        &self,
        task_ids: Vec<String>,
        envs: HashMap<String, HashMap<String, String>>,
        _collect_inputs: bool,
    ) -> anyhow::Result<HashMap<String, PartialHash>> {
        self.envs.lock().unwrap().extend(envs);
        Ok(task_ids
            .into_iter()
            .map(|id| {
                let hash = PartialHash {
                    value: format!("p-{id}"),
                    details: json!({ "node": "v" }),
                    inputs: None,
                };
                (id, hash)
            })
            .collect())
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
    store_delay: Duration,
    storing: Rc<Cell<usize>>,
    most_storing: Rc<Cell<usize>>,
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
        self.stores.borrow_mut().push(hash);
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
/// runs 5s, `serve-streamed` streams its header, `serve-unchecked` does too,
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
/// `readyWhen`: its options, no overrides and an empty schema
fn server_ready_when(id: &str, ready_when: Value) -> Arc<ReadyWhenInputs> {
    let input: Value = serde_json::from_str(&run_commands_input(id).unwrap()).unwrap();
    let inputs = json!({
        "overrides": {}, "configuration": "", "options": input["options"],
        "readyWhen": ready_when, "runCommands": true, "schema": 0,
        "projectRoot": "", "projectName": id, "relativeCwd": "",
    });
    let schema: JsValue = serde_json::from_str(r#"{ "properties": {} }"#).unwrap();
    Arc::new(ReadyWhenInputs::parse(&inputs.to_string(), &[Some(Arc::new(schema))]).unwrap())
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

/// `par-*` run their commands in parallel; `prefixed*` stream with
/// `NX_PREFIX_OUTPUT`; `*colored*` have colors on
fn styled_plan(id: &str) -> Option<Value> {
    let (commands, extra): (&[&str], Value) = match id {
        "par-ok" => (&["sleep 0.3; echo one", "echo two"], json!({})),
        "par-fail" => (&["sleep 5", "echo bad; exit 2"], json!({})),
        "par-ready" => (
            &[
                "echo starting; sleep 0.3; echo up; sleep 1; echo late",
                "sleep 1",
            ],
            json!({ "readyWhen": ["up"] }),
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

/// What `forkMessage` gives a `fork*` task. `fork-deaf`'s is more than a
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
            # Keeps the channel open past the exit
            fork-lingering) sleep 3 >/dev/null 2>&1 & exit 0 ;;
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
            Entry::Warn { title, body_lines } => {
                self.warnings.borrow_mut().push(title.to_string());
                ("warn", json!({ "title": title, "bodyLines": body_lines }))
            }
            Entry::Log { message, level } => (
                "log",
                match level {
                    LogLevel::Info => json!({ "message": message, "error": false }),
                    LogLevel::Warning => {
                        json!({ "message": message, "error": false, "warning": true })
                    }
                    LogLevel::Error => json!({ "message": message, "error": true }),
                },
            ),
            Entry::InvocationLoop { chain, task_id, .. } => (
                "reportInvocationLoop",
                json!({ "chain": chain, "taskId": task_id }),
            ),
        };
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

    fn call(
        &self,
        kind: &'static str,
        payload: Value,
    ) -> LocalBoxFuture<'_, anyhow::Result<Value>> {
        async move {
            let ids = task_ids(&payload);
            self.calls
                .borrow_mut()
                .push((kind.to_string(), payload.clone()));
            self.log
                .borrow_mut()
                .push(format!("{kind} {}", ids.join(",")));
            if let Some(events) = &self.events {
                events
                    .lock()
                    .unwrap()
                    .push(format!("{kind} {}", ids.join(",")));
            }
            if let Some((_, delay)) = self.slow_calls.iter().find(|(k, _)| *k == kind) {
                tokio::time::sleep(*delay).await;
            }
            if self.failing_calls.contains(&kind) {
                anyhow::bail!("{kind} failed");
            }
            let each = |value: &dyn Fn(&str) -> Value| {
                Value::Object(ids.iter().map(|id| (id.clone(), value(id))).collect())
            };
            Ok(match kind {
                "init" => json!({
                    "projectDependencies": {},
                    "remoteCache": match (&self.remote_hits, &self.http) {
                        (Some(_), _) => json!("js"),
                        (None, Some(_)) => json!("http"),
                        (None, None) => Value::Null,
                    },
                    "daemon": self.daemon,
                }),
                "startCacheHits" => payload["check"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|id| json!(id.as_str().unwrap().starts_with("kept")))
                    .collect(),
                "remoteCacheGetBatch" => {
                    let remote = self.remote_hits.as_ref().expect("a remote cache");
                    ids.iter()
                        .filter_map(|id| {
                            let (code, output) = remote.get(id)?;
                            Some(json!({ "taskId": id, "code": code, "terminalOutput": output }))
                        })
                        .collect()
                }
                "processTasks" => each(&|id| {
                    let known = self.task_hashes.borrow().get(id).cloned();
                    json!({ "hash": known.unwrap_or_else(|| format!("h-{id}")) })
                }),
                "hashTasks" => {
                    let hashes = each(&|id| json!(format!("js-{id}")));
                    for (id, hash) in hashes.as_object().unwrap() {
                        let hash = hash.as_str().unwrap().to_string();
                        self.task_hashes.borrow_mut().insert(id.clone(), hash);
                    }
                    hashes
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
                "startBatch" => self.batch_start.clone(),
                "batchTaskResult" => {
                    let message: Value =
                        serde_json::from_str(payload["message"].as_str().unwrap()).unwrap();
                    batch_report(message["task"].as_str().unwrap(), &message["result"])
                }
                "batchResults" => {
                    let message: Value =
                        serde_json::from_str(payload["message"].as_str().unwrap()).unwrap();
                    let results = message["results"].as_object().unwrap();
                    results.iter().map(|(id, r)| batch_report(id, r)).collect()
                }
                "forkTaskGraph" => json!(r#"{"g":1}"#),
                "continuousOutput" => {
                    tokio::time::sleep(self.chunk_delay).await;
                    Value::Null
                }
                "continuousTaskOutput" => {
                    tokio::time::sleep(self.continuous_output_delay).await;
                    self.log
                        .borrow_mut()
                        .push(format!("continuousTaskOutput-done {}", ids.join(",")));
                    Value::Null
                }
                "postRunSteps" => {
                    self.post_runs.borrow_mut().push(payload.clone());
                    tokio::time::sleep(self.post_run_delay).await;
                    self.log
                        .borrow_mut()
                        .push(format!("postRunSteps-done {}", ids.join(",")));
                    Value::Null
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
struct FakeRows(Rc<FakeHost>);

impl FakeRows {
    fn log(&self, kind: &str, id: &str) -> anyhow::Result<()> {
        self.0.log.borrow_mut().push(format!("{kind} {id}"));
        Ok(())
    }
}

impl TaskRows for FakeRows {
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
    let graph = IndexedTaskGraph::new(OrchestratorTaskGraph {
        tasks: ids
            .iter()
            .map(|id| OrchestratorTask {
                id: id.to_string(),
                project: id.to_string(),
                target: "t".into(),
                configuration: None,
                project_root: None,
                continuous: id.starts_with("serve"),
                parallelism: true,
                cache: cacheable,
                outputs: vec![],
            })
            .collect(),
        roots: tasks
            .iter()
            .filter(|(_, deps)| deps.is_empty())
            .map(|(id, _)| id.to_string())
            .collect(),
        dependencies: tasks.iter().map(|(_, deps)| split(deps, false)).collect(),
        continuous_dependencies: tasks.iter().map(|(_, deps)| split(deps, true)).collect(),
    })
    .unwrap();
    let forked = |id: &str| host.fork_messages.contains_key(id) || id.starts_with("fork");
    let statics = ids
        .iter()
        .map(|id| {
            let executor_name = host.executor_names.get(*id).cloned().unwrap_or_else(|| {
                Ok(Some(
                    if id.ends_with("noop") {
                        "nx:noop"
                    } else if forked(id) {
                        "@nx/fake:exec"
                    } else {
                        "nx:run-commands"
                    }
                    .into(),
                ))
            });
            let run_commands = executor_name
                .as_ref()
                .is_ok_and(|e| e.as_deref() == Some("nx:run-commands"));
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
                executor_name,
                batch_info: Ok((false, false)),
                has_ready_when_config: ready_when.is_some(),
                has_outputs,
                overrides_hash: String::new(),
                hash: (!id.starts_with("unhashed") && !id.starts_with("custom"))
                    .then(|| format!("h-{id}")),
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
                ultracache_off: id.contains("untraced"),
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
    let host = Rc::new(host);
    let mut config = OrchestratorConfig {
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
        producer_waits: host.producer_waits.clone(),
        life_cycles: host.life_cycles.clone(),
        ..Default::default()
    };
    if let Some(configure) = host.configure {
        configure(&mut config);
    }
    let tracker = host.tracker.take();
    let rows = host
        .rows
        .take()
        .unwrap_or_else(|| Box::new(FakeRows(Rc::clone(&host))));
    let o = Orchestrator::new(
        Rc::clone(&host) as Rc<dyn Host>,
        Arc::new(graph),
        config,
        statics,
        tracker,
        Some(rows),
        None,
        cache,
        http_cache_source,
        hashing,
    );
    (host, o)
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

#[test]
fn a_finished_task_frees_its_slot_before_its_post_run_steps_settle() {
    let log = run(&[("a", NONE), ("b", NONE), ("c", NONE)], 2, false, POST_RUN);
    let first_done =
        position(&log, "postRunSteps-done a").min(position(&log, "postRunSteps-done b"));
    assert!(started(&log, "c") < first_done, "{log:#?}");
}

#[test]
fn the_rust_life_cycles_hear_each_task_with_the_times_js_gives_it() {
    use super::super::life_cycles::{NativeLifeCycles, NativeLifeCyclesOptions, tests::iso};
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("run.json");
    let profile = dir.path().join("profile.json");
    let life_cycles = NativeLifeCycles::new(
        NativeLifeCyclesOptions {
            run_information_path: path.to_string_lossy().into(),
            command: "nx run-many -t t".into(),
            verbose: false,
            timings: true,
            profile_file: Some(profile.to_string_lossy().into()),
        },
        None,
    );
    life_cycles.start_command();
    life_cycles.collect_task_results();
    let host = FakeHost {
        life_cycles: Some(life_cycles.set.clone()),
        // A fork JSON cannot carry fails before it starts
        executor_names: HashMap::from([("bad".into(), Ok(Some("@nx/fake:exec".into())))]),
        ..Default::default()
    };
    let cache = Arc::new(FakeCache {
        hits: HashMap::from([("h-hit".to_string(), (0, "cached".to_string()))]),
        ..Default::default()
    });
    let host = run_on(
        host,
        cache,
        true,
        false,
        &[
            ("a", NONE),
            ("hit", NONE),
            ("bad", NONE),
            ("serve-crash", NONE),
            ("slow", &["~serve-crash"]),
            ("fail-b", &["a"]),
            ("c", &["fail-b"]),
        ],
        3,
        false,
    );
    let end = life_cycles.end_command();

    assert_eq!(end.error, None);
    assert!(
        end.writes[0]
            .text
            .starts_with("Task Execution Timings:\n{\n"),
        "{}",
        end.writes[0].text
    );
    let run: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
    let tasks: HashMap<&str, &Value> = run["tasks"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| (t["taskId"].as_str().unwrap(), t))
        .collect();
    // A skipped task never starts, and is not reported
    let mut ids: Vec<&str> = tasks.keys().copied().collect();
    ids.sort();
    assert_eq!(ids, ["a", "bad", "fail-b", "hit", "serve-crash", "slow"]);
    let payloads = |kind: &str| -> Vec<Value> {
        host.calls
            .borrow()
            .iter()
            .filter(|(k, _)| k == kind)
            .map(|(_, payload)| payload.clone())
            .collect()
    };
    let field = |id: &str, key: &str| tasks[id][key].as_str().unwrap().to_string();
    // Each end is the stamp JS was handed: `setEndTime`'s, else its post-run's
    for id in ids {
        let set_end = payloads("setEndTime")
            .into_iter()
            .find(|p| p["taskId"] == id)
            .map(|p| p["endTime"].as_f64().unwrap());
        let post_run = payloads("postRunSteps")
            .into_iter()
            .find(|p| {
                p["results"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|r| r["taskId"] == id)
            })
            .map(|p| p["endedAt"].as_f64().unwrap());
        let ended = set_end
            .or(post_run)
            .unwrap_or_else(|| panic!("no end for {id}"));
        assert_eq!(field(id, "endTime"), iso(ended), "{id}");
    }
    let started = payloads("startTasks")
        .into_iter()
        .find(|p| p["taskIds"][0] == "a")
        .unwrap();
    assert_eq!(
        field("a", "startTime"),
        iso(started["startTime"].as_f64().unwrap())
    );
    let hit_start = payloads("startCacheHits")
        .into_iter()
        .find_map(|p| p["start"]["startTime"].as_f64())
        .unwrap();
    assert_eq!(field("hit", "startTime"), iso(hit_start));
    assert_eq!(tasks["hit"]["status"], json!(0));
    let profile: Value = serde_json::from_str(&std::fs::read_to_string(&profile).unwrap()).unwrap();
    let thread_names = profile
        .as_array()
        .unwrap()
        .iter()
        .filter(|e| e["name"] == "thread_name")
        .count();
    assert!(thread_names > 0, "{profile:#}");

    let summary = life_cycles
        .performance_summary(super::super::life_cycles::NativePerformanceEnv {
            hash_windows: vec![],
            skip_nx_cache: false,
            remote_cache_enabled: false,
            cloud_opted_out: false,
            is_ci: false,
            distributing: false,
            cores: 4.0,
        })
        .expect("a summary, from each task's start and end");
    assert_eq!(summary.parallel, 3.0);
    assert_eq!(summary.cache_hits, 1);
    assert!(
        summary.failed_tasks.contains(&"fail-b".to_string()),
        "{summary:?}"
    );

    // Each task's last result as JS's `endTasks` handler was given it; the order
    // can differ, as each side awaits its own work
    let mut expected: Vec<(String, Value)> = vec![];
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
                        .map(|r| r["terminalOutput"].clone());
                    let mut e = e.clone();
                    e["terminalOutput"] = output.unwrap_or(Value::Null);
                    e
                })
                .collect(),
            _ => continue,
        };
        for r in ended {
            let id = r["taskId"].as_str().unwrap().to_string();
            let r = json!([r["status"], r["code"], r["terminalOutput"]]);
            match expected.iter_mut().find(|(i, _)| *i == id) {
                Some(e) => e.1 = r,
                None => expected.push((id, r)),
            }
        }
    }
    let results: Vec<(String, Value)> = life_cycles
        .take_task_results()
        .into_iter()
        .map(|r| (r.task_id, json!([r.status, r.code, r.terminal_output])))
        .collect();
    let sorted = |mut v: Vec<(String, Value)>| {
        v.sort_by(|a, b| a.0.cmp(&b.0));
        v
    };
    assert_eq!(sorted(results.clone()), sorted(expected));
    assert!(results.iter().any(|(_, r)| r[2].is_string()), "{results:?}");
}

#[test]
fn the_rust_life_cycles_hear_the_run_start() {
    let (life_cycles, heard) = super::super::life_cycles::tests::hearing();
    run_on(
        FakeHost {
            life_cycles: Some(life_cycles),
            ..Default::default()
        },
        Arc::default(),
        true,
        false,
        &[("a", NONE), ("b", &["a"])],
        2,
        false,
    );
    let heard = heard.lock().unwrap();
    assert_eq!(heard[0], "start_run 2");
}

#[test]
fn the_rust_life_cycles_hear_a_batch_s_tasks_and_their_hashing() {
    let (life_cycles, heard) = super::super::life_cycles::tests::hearing();
    let host = FakeHost {
        life_cycles: Some(life_cycles),
        batch_start: json!({ "stopped": true }),
        ..Default::default()
    };
    let (_host, o) = orchestrator(
        host,
        Arc::default(),
        false,
        false,
        &[("a", NONE), ("b", NONE)],
        1,
        false,
    );
    block_on(async {
        o.init().await.unwrap();
        o.apply_from_cache_or_run_batch(true, batch_of(&[0, 1]), 0)
            .await
    })
    .unwrap();
    let heard = heard.lock().unwrap();
    assert!(heard.contains(&"batch a,b".to_string()), "{heard:?}");
    assert!(heard.contains(&"hashed".to_string()), "{heard:?}");
}

#[test]
fn a_task_keeps_its_slot_until_its_post_run_steps_settle_at_parallel_1() {
    let log = run(&[("a", NONE), ("b", NONE)], 1, false, POST_RUN);
    assert!(
        position(&log, "postRunSteps-done a") < started(&log, "b"),
        "{log:#?}"
    );
}

#[test]
fn with_bail_a_task_keeps_its_slot_until_its_post_run_steps_settle() {
    let log = run(&[("a", NONE), ("b", NONE), ("c", NONE)], 2, true, POST_RUN);
    let first_done =
        position(&log, "postRunSteps-done a").min(position(&log, "postRunSteps-done b"));
    assert!(first_done < started(&log, "c"), "{log:#?}");
}

#[test]
fn a_task_with_dependents_hands_its_slot_to_the_one_it_unblocks() {
    // a unblocks d, which ranks above x for having a dependent of its own
    let log = run(
        &[
            ("a", NONE),
            ("slow", NONE),
            ("x", NONE),
            ("d", &["a"]),
            ("e", &["d"]),
        ],
        2,
        false,
        POST_RUN,
    );
    assert!(started(&log, "d") < started(&log, "x"), "{log:#?}");
}

#[test]
fn estimates_come_from_task_history_not_the_host() {
    let graph = IndexedTaskGraph::new(OrchestratorTaskGraph {
        tasks: vec![OrchestratorTask {
            id: "app:build:prod".into(),
            project: "app".into(),
            target: "build".into(),
            configuration: Some("prod".into()),
            project_root: None,
            continuous: false,
            parallelism: true,
            cache: false,
            outputs: vec![],
        }],
        roots: vec!["app:build:prod".into()],
        dependencies: vec![vec![]],
        continuous_dependencies: vec![vec![]],
    })
    .unwrap();
    let statics = vec![TaskStatic {
        executor_name: Ok(Some("nx:run-commands".into())),
        batch_info: Ok((false, false)),
        has_ready_when_config: false,
        has_outputs: false,
        overrides_hash: String::new(),
        hash: Some("h".into()),
        command_hash: None,
        env_owner_target: None,
        stream_output: false,
        run_commands_options: None,
        fork_message: None,
        direct_output: false,
        ultracache_off: false,
        ready_when: None,
    }];
    let host = Rc::new(FakeHost::default());
    let asked = Rc::new(RefCell::new(vec![]));
    let source = {
        let asked = Rc::clone(&asked);
        Box::new(move |targets: Vec<TaskTarget>| {
            asked.borrow_mut().extend(targets);
            Ok(HashMap::from([("app:build:prod".to_string(), 42.0)]))
        }) as EstimatesSource
    };
    let o = Orchestrator::new(
        Rc::clone(&host) as Rc<dyn Host>,
        Arc::new(graph),
        OrchestratorConfig::default(),
        statics,
        None,
        None,
        Some(source),
        Arc::new(FakeCache::default()),
        None,
        None,
    );
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .build()
        .unwrap();
    tokio::task::LocalSet::new().block_on(&runtime, async { o.init().await.unwrap() });

    assert_eq!(
        *asked.borrow(),
        vec![TaskTarget {
            project: "app".into(),
            target: "build".into(),
            configuration: Some("prod".into()),
        }]
    );
    assert_eq!(
        o.schedule.borrow().estimated_task_timings(),
        &HashMap::from([("app:build:prod".to_string(), 42.0)])
    );
}

/// Each task's last `postRunSteps` result and whether it was replayed
fn post_run_results(host: &FakeHost) -> HashMap<String, (Value, bool)> {
    host.post_runs
        .borrow()
        .iter()
        .flat_map(|p| {
            let replayed = p["replayed"].as_bool().unwrap();
            p["results"]
                .as_array()
                .unwrap()
                .iter()
                .map(move |r| {
                    (
                        r["taskId"].as_str().unwrap().to_string(),
                        (r.clone(), replayed),
                    )
                })
                .collect::<Vec<_>>()
        })
        .collect()
}

#[test]
fn local_cache_hits_are_replayed_without_a_host_lookup() {
    let cache = Arc::new(FakeCache {
        hits: HashMap::from([("h-a".to_string(), (0, "cached a".to_string()))]),
        ..Default::default()
    });
    let host = run_on(
        FakeHost::default(),
        Arc::clone(&cache),
        true,
        false,
        &[("a", NONE), ("b", NONE)],
        1,
        false,
    );
    let log = host.log.borrow();
    assert!(
        !log.iter().any(|l| l.starts_with("remoteCacheGetBatch")),
        "{log:#?}"
    );

    let results = post_run_results(&host);
    let (a, replayed) = &results["a"];
    assert!(replayed);
    assert_eq!(a["status"], "local-cache-kept-existing");
    assert_eq!(a["terminalOutput"], "cached a");
    // b missed, ran, and was written back from here
    assert_eq!(results["b"].0["status"], "success");
    assert_eq!(*cache.puts.lock().unwrap(), ["h-b"]);
    let b_post_run = host
        .post_runs
        .borrow()
        .iter()
        .find(|p| p["results"][0]["taskId"] == "b")
        .cloned()
        .unwrap();
    assert_eq!(b_post_run["cached"][0]["taskId"], "b");
}

#[test]
fn only_local_misses_go_to_the_remote_cache() {
    let cache = Arc::new(FakeCache {
        hits: HashMap::from([("h-a".to_string(), (0, "cached a".to_string()))]),
        ..Default::default()
    });
    let host = FakeHost {
        remote_hits: Some(HashMap::from([(
            "b".to_string(),
            (0, "remote b".to_string()),
        )])),
        ..Default::default()
    };
    let host = run_on(
        host,
        Arc::clone(&cache),
        true,
        false,
        &[("a", NONE), ("b", NONE), ("c", NONE)],
        3,
        false,
    );
    let log = host.log.borrow();
    position(&log, "remoteCacheGetBatch b,c");

    let results = post_run_results(&host);
    assert_eq!(results["b"].0["status"], "remote-cache");
    assert_eq!(results["b"].0["terminalOutput"], "remote b");
    assert_eq!(results["c"].0["status"], "success");
    assert_eq!(*cache.puts.lock().unwrap(), ["h-c"]);
}

#[test]
fn a_planned_task_prints_before_its_cache_write_finishes() {
    let events = Arc::new(Mutex::new(vec![]));
    let cache = Arc::new(FakeCache {
        put_delay: Duration::from_millis(200),
        events: Some(Arc::clone(&events)),
        ..Default::default()
    });
    let host = FakeHost {
        events: Some(Arc::clone(&events)),
        ..Default::default()
    };
    run_on(host, cache, true, false, &[("a", NONE)], 1, false);
    let events = events.lock().unwrap();
    assert!(
        position(&events, "printPlannedOutput a") < position(&events, "put h-a"),
        "{events:#?}"
    );
}

#[test]
fn hits_are_restored_unless_the_daemon_has_their_outputs() {
    let cache = Arc::new(FakeCache {
        hits: HashMap::from([
            ("h-copied".to_string(), (0, "c".to_string())),
            ("h-kept".to_string(), (0, "k".to_string())),
        ]),
        ..Default::default()
    });
    let host = FakeHost {
        daemon: true,
        ..Default::default()
    };
    let host = run_on(
        host,
        cache,
        true,
        true,
        &[("copied", NONE), ("kept", NONE)],
        2,
        false,
    );
    let results = post_run_results(&host);
    assert_eq!(results["copied"].0["status"], "local-cache");
    assert_eq!(results["kept"].0["status"], "local-cache-kept-existing");
    // Only restored outputs are recorded, with the files the restore wrote
    let record: Vec<Value> = host
        .post_runs
        .borrow()
        .iter()
        .flat_map(|p| p["record"].as_array().unwrap().clone())
        .collect();
    assert_eq!(
        record,
        [json!({ "taskId": "copied", "files": [{ "path": "out", "stamp": "1:1" }] })]
    );
}

#[test]
fn http_cache_misses_are_fetched_and_stored_without_the_host() {
    let cache = Arc::new(FakeCache {
        hits: HashMap::from([("h-a".to_string(), (0, "cached a".to_string()))]),
        ..Default::default()
    });
    let remote = Rc::new(FakeRemote {
        hits: HashMap::from([
            ("h-b".to_string(), (0, "remote b".to_string())),
            ("h-linked".to_string(), (0, "remote linked".to_string())),
        ]),
        ..Default::default()
    });
    let host = FakeHost {
        http: Some(Rc::clone(&remote)),
        ..Default::default()
    };
    let host = run_on(
        host,
        Arc::clone(&cache),
        true,
        false,
        &[("a", NONE), ("b", NONE), ("linked", NONE), ("c", NONE)],
        4,
        false,
    );
    assert!(
        !host
            .log
            .borrow()
            .iter()
            .any(|l| l.starts_with("remoteCacheGetBatch")),
        "{:#?}",
        host.log.borrow()
    );
    let results = post_run_results(&host);
    assert_eq!(results["b"].0["status"], "remote-cache");
    assert_eq!(results["b"].0["terminalOutput"], "remote b");
    assert_eq!(results["linked"].0["status"], "success");
    assert_eq!(results["c"].0["status"], "success");
    assert_eq!(
        *host.warnings.borrow(),
        ["Ignoring the remote cache result for linked"]
    );

    // Only local misses are fetched
    let mut fetched = remote.retrieves.borrow().clone();
    fetched.sort();
    assert_eq!(fetched, ["h-b", "h-c", "h-linked"]);
    let mut stored = remote.stores.borrow().clone();
    stored.sort();
    assert_eq!(stored, ["h-c", "h-linked"]);
    // JS doesn't upload what Rust already did
    let uploads: Vec<Value> = host
        .post_runs
        .borrow()
        .iter()
        .flat_map(|p| p["cached"].as_array().unwrap().clone())
        .map(|c| c["upload"].clone())
        .collect();
    assert_eq!(uploads, [json!(false), json!(false)]);
}

#[test]
fn http_cache_read_failures_warn_and_run_the_task() {
    let remote = Rc::new(FakeRemote {
        retrieve_failure: Some(napi::Status::GenericFailure),
        ..Default::default()
    });
    let host = FakeHost {
        http: Some(Rc::clone(&remote)),
        ..Default::default()
    };
    let host = run_on(host, Arc::default(), true, false, &[("a", NONE)], 1, false);
    assert_eq!(
        *host.warnings.borrow(),
        ["Failed to read from the remote cache for a"]
    );
    assert_eq!(post_run_results(&host)["a"].0["status"], "success");
    // A failed read isn't retried
    assert_eq!(*remote.retrieves.borrow(), ["h-a"]);
    assert_eq!(*remote.stores.borrow(), ["h-a"]);
}

#[test]
#[should_panic(expected = "the server is down")]
fn a_fatal_http_cache_error_stops_the_run() {
    let host = FakeHost {
        http: Some(Rc::new(FakeRemote {
            retrieve_failure: Some(napi::Status::InvalidArg),
            ..Default::default()
        })),
        ..Default::default()
    };
    run_on(host, Arc::default(), true, false, &[("a", NONE)], 1, false);
}

#[test]
fn http_cache_hits_are_applied_one_at_a_time() {
    let cache = Arc::new(FakeCache {
        apply_delay: Duration::from_millis(50),
        ..Default::default()
    });
    let remote = Rc::new(FakeRemote {
        hits: ["a", "b", "c"]
            .map(|id| (format!("h-{id}"), (0, format!("remote {id}"))))
            .into(),
        ..Default::default()
    });
    let host = FakeHost {
        http: Some(remote),
        ..Default::default()
    };
    let host = run_on(
        host,
        Arc::clone(&cache),
        true,
        false,
        &[("a", NONE), ("b", NONE), ("c", NONE)],
        3,
        false,
    );
    assert_eq!(post_run_results(&host)["c"].0["status"], "remote-cache");
    // Outputs may nest, as `dist` and `dist/docs`
    assert_eq!(cache.most_applying.load(Ordering::SeqCst), 1);
}

#[test]
fn a_failed_upload_is_retried() {
    let remote = Rc::new(FakeRemote {
        store_failures: Cell::new(2),
        ..Default::default()
    });
    let host = FakeHost {
        http: Some(Rc::clone(&remote)),
        ..Default::default()
    };
    let host = run_on(host, Arc::default(), true, false, &[("a", NONE)], 1, false);
    assert_eq!(*remote.stores.borrow(), ["h-a", "h-a", "h-a"]);
    assert!(host.warnings.borrow().is_empty());
}

#[test]
fn uploads_are_not_capped_by_parallel() {
    let remote = Rc::new(FakeRemote {
        store_delay: Duration::from_millis(50),
        ..Default::default()
    });
    let host = FakeHost {
        http: Some(Rc::clone(&remote)),
        ..Default::default()
    };
    let tasks = [("a", NONE), ("b", NONE), ("c", NONE)];
    let (_host, o) = orchestrator(host, Arc::default(), true, false, &tasks, 1, false);
    let results: Vec<TaskResult> = tasks
        .iter()
        .map(|(id, _)| TaskResult {
            task_id: id.to_string(),
            status: TaskStatus::Success,
            code: 0,
            terminal_output: Some(String::new()),
        })
        .collect();
    let cached = block_on(async {
        o.init().await.unwrap();
        o.cache_results(&results).await.unwrap()
    });
    assert_eq!(cached.len(), 3);
    // As a batch's would, with JS's Promise.all
    assert_eq!(remote.most_storing.get(), 3);
}

fn vars(pairs: &[(&str, &str)]) -> HashMap<String, String> {
    pairs
        .iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect()
}

#[test]
fn tasks_without_a_custom_hasher_hash_in_rust() {
    let cache = Arc::new(FakeCache::default());
    let hashing = Arc::new(FakeHashing::default());
    let workspace = tempfile::tempdir().unwrap();
    std::fs::write(workspace.path().join(".env"), "ROOT=r").unwrap();
    std::fs::write(workspace.path().join(".env.t"), "C=$A").unwrap();
    let host = FakeHost {
        hashing: Some(Arc::clone(&hashing)),
        workspace: Some(workspace.path().into()),
        process_env: vars(&[("A", "1"), ("ROOT", "r"), ("NX_LOAD_DOT_ENV_FILES", "true")]),
        ..Default::default()
    };
    let host = run_on(
        host,
        Arc::clone(&cache),
        true,
        false,
        &[("unhashed", NONE), ("custom", NONE)],
        2,
        false,
    );
    let log = host.log.borrow();
    assert!(!log.iter().any(|call| call.starts_with("taskEnvs")));
    position(&log, "setTaskHashes unhashed");
    position(&log, "hashTasks custom");

    // `createHashDetails`: the command hash folds into the planned hash
    let value = crate::native::hasher::hash_array(vec![
        Some("p-unhashed".to_string()),
        Some("cmd-unhashed".to_string()),
    ]);
    assert_eq!(
        *host.set_hashes.borrow(),
        [json!({
            "taskId": "unhashed",
            "value": value,
            "command": "cmd-unhashed",
            "details": { "node": "v" },
        })]
    );
    // The root `.env` is unloaded, then loaded again as one of the task's
    assert_eq!(
        hashing.envs.lock().unwrap()["unhashed"],
        vars(&[
            ("A", "1"),
            ("C", "1"),
            ("ROOT", "r"),
            ("NX_LOAD_DOT_ENV_FILES", "true")
        ])
    );
    let mut puts = cache.puts.lock().unwrap().clone();
    puts.sort();
    let mut expected = vec!["js-custom".to_string(), value];
    expected.sort();
    assert_eq!(puts, expected);
}

#[test]
fn rust_plans_the_run_commands_tasks_it_reads_exactly_and_fails_the_rest() {
    let workspace = tempfile::tempdir().unwrap();
    let input = |unparsed: &str| {
        format!(
            r#"{{ "overrides": {{ "__overrides_unparsed__": {unparsed} }},
                 "options": {{ "command": "echo $NX_TASK_TARGET_PROJECT {{args.x}}" }} }}"#
        )
    };
    let host = FakeHost {
        workspace: Some(workspace.path().into()),
        process_env: vars(&[("PATH", "/usr/bin:/bin")]),
        run_commands_options: HashMap::from([
            ("b".to_string(), input(r#"["--x=1"]"#)),
            // yargs reads this key off a JS object
            ("c".to_string(), input(r#"["--constructor"]"#)),
        ]),
        ..Default::default()
    };
    let host = run_on(
        host,
        Arc::default(),
        false,
        false,
        &[("a", NONE), ("b", NONE), ("c", NONE)],
        1,
        false,
    );
    let log = host.log.take();
    assert!(
        started(&log, "b") < position(&log, "postRunSteps b"),
        "{log:#?}"
    );
    let results = post_run_results(&host);
    let (failed, _) = &results["c"];
    assert_eq!(failed["status"], "failure");
    let output = failed["terminalOutput"].as_str().unwrap();
    assert!(
        output.contains(&cannot_run_message(
            "c",
            "JS looks 'constructor' up on objects' prototypes"
        )),
        "{output:?}"
    );
    let (result, _) = &results["b"];
    assert_eq!(result["status"], "success");
    assert!(
        result["terminalOutput"]
            .as_str()
            .unwrap()
            .ends_with("echo $NX_TASK_TARGET_PROJECT 1\r\n\r\nb 1\n"),
        "{result}"
    );
}

#[test]
fn rust_plans_a_run_commands_task_it_dispatches_without_a_plan() {
    // Whatever the command runner
    for process_env in [vars(&[]), vars(&[("NX_NATIVE_COMMAND_RUNNER", "false")])] {
        let workspace = tempfile::tempdir().unwrap();
        let host = FakeHost {
            workspace: Some(workspace.path().into()),
            process_env,
            run_commands_options: HashMap::from([(
                "a".to_string(),
                r#"{ "overrides": {}, "options": { "command": "echo a" } }"#.to_string(),
            )]),
            ..Default::default()
        };
        let host = run_on(host, Arc::default(), false, false, &[("a", NONE)], 1, false);
        let log = host.log.take();
        position(&log, "startTasks a");
        let (result, _) = &post_run_results(&host)["a"];
        assert_eq!(result["status"], "success");
    }
}

#[test]
fn rust_runs_a_run_commands_task_with_no_commands() {
    let workspace = tempfile::tempdir().unwrap();
    let options = |o: &str| format!(r#"{{ "overrides": {{}}, "options": {o} }}"#);
    let host = FakeHost {
        workspace: Some(workspace.path().into()),
        run_commands_options: HashMap::from([
            ("a".to_string(), options(r#"{ "commands": [] }"#)),
            // Its env, with the file it cannot read, is never built
            (
                "b".to_string(),
                options(
                    r#"{ "commands": [], "parallel": true, "readyWhen": ["up"],
                         "envFile": "missing.env" }"#,
                ),
            ),
        ]),
        ..Default::default()
    };
    let host = run_on(
        host,
        Arc::default(),
        false,
        false,
        &[("a", NONE), ("b", NONE)],
        2,
        false,
    );
    host.log.take();
    let results = post_run_results(&host);
    for id in ["a", "b"] {
        let result = &results[id].0;
        assert_eq!(
            (&result["code"], &result["terminalOutput"]),
            (&json!(0), &json!("")),
            "{result}"
        );
    }
}

#[test]
fn a_noop_task_starts_and_prints_nothing() {
    let run = |id: &str| {
        let host = run_on(
            FakeHost::default(),
            Arc::default(),
            true,
            false,
            &[(id, NONE)],
            1,
            false,
        );
        host.log.take();
        host
    };
    let host = run("noop");
    assert!(calls_of(&host, "printPlannedOutput").is_empty());
    let [post_run] = host.post_runs.take().try_into().unwrap();
    assert_eq!(post_run["exited"], Value::Null);
    let result = &post_run["results"][0];
    assert_eq!(
        (&result["code"], &result["terminalOutput"]),
        (&json!(0), &json!(""))
    );
    // Its exit stops the run, as a server's does
    let host = run("serve-noop");
    assert_eq!(
        calls_of(&host, "continuousTaskOutput"),
        [json!({
            "taskId": "serve-noop", "code": 0, "terminalOutput": "",
            "readinessFailure": null, "print": false, "writtenByChild": false
        })]
    );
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
    let (_host, mut o) = orchestrator(host, Arc::default(), false, false, &[(id, NONE)], 1, false);
    configure(&mut Rc::get_mut(&mut o).unwrap().config);
    block_on(async {
        o.init().await.unwrap();
        o.load_task_envs(&[0]).await;
        // `plan_fork`: its TUI rows have no TUI handle
        match o.plan_fork(0, &HashMap::new()).await {
            (TaskPlan::Fork(plan), logged) => (plan, logged),
            _ => panic!("Rust planned no fork for {id}"),
        }
    })
}

#[test]
fn a_fork_gets_a_pty_where_forks_on_pseudo_terminal_gives_one() {
    let pty = |c: &mut OrchestratorConfig| c.pty_supported = true;
    let initiated = |c: &mut OrchestratorConfig| {
        c.pty_supported = true;
        c.initiating_project = Some("streamed".into());
    };
    let tui = |c: &mut OrchestratorConfig| {
        c.pty_supported = true;
        c.tui_enabled = true;
    };
    let logged = Some("run streamed:t --a".to_string());
    // `disablePseudoTerminal` without an initiating project
    let (plan, printed) = planned_fork("streamed", &[], pty);
    assert!(!plan.pty && plan.stream_output && plan.command_label.is_none());
    assert_eq!(printed, logged);
    let (plan, printed) = planned_fork("streamed", &[], initiated);
    assert!(plan.pty);
    assert_eq!(plan.command_label.as_deref(), Some("nx run streamed:t --a"));
    assert_eq!(printed, None);
    // Prefixed lines need pipes
    let (plan, printed) = planned_fork("streamed", &[("NX_PREFIX_OUTPUT", "true")], initiated);
    assert!(!plan.pty);
    assert_eq!(plan.prefix.as_deref(), Some("streamed"));
    assert_eq!(printed, logged);
    // The TUI shows every task on a pty, and streams none
    let (plan, printed) = planned_fork("a", &[("NX_PREFIX_OUTPUT", "true")], tui);
    assert!(plan.pty && !plan.stream_output && plan.prefix.is_none());
    assert_eq!(plan.command_label.as_deref(), Some("nx run a:t --a"));
    assert_eq!(printed, None);
    let (plan, printed) = planned_fork("a", &[], |c| c.tui_enabled = true);
    assert!(!plan.pty && plan.command_label.is_none() && printed.is_none());
    let (plan, printed) = planned_fork("a", &[], initiated);
    assert!(!plan.pty && plan.command_label.is_none() && printed.is_none());
}

#[test]
fn prints_the_command_as_get_printable_command_args_for_task_does() {
    let task = |target: &str, configuration: Option<&str>| OrchestratorTask {
        id: String::new(),
        project: "p".into(),
        target: target.into(),
        configuration: configuration.map(Into::into),
        project_root: None,
        continuous: false,
        parallelism: true,
        cache: false,
        outputs: vec![],
    };
    let json = r#"{"overrides":{"__overrides_unparsed__":["--a=1","b c"]}}"#;
    assert_eq!(
        super::printable_command(&task("a:b", Some("prod")), json).as_deref(),
        Some(r#"run p:"a:b":prod --a=1 b c"#)
    );
    assert_eq!(
        super::printable_command(&task("t", Some("")), json).as_deref(),
        Some("run p:t --a=1 b c")
    );
    // JS spreads what it finds, or throws
    for (unparsed, printed) in [
        (r#""""#, "run p:t"),
        (r#""ab""#, "run p:t a b"),
        (
            r#"[1, null, true, [2, null], {}]"#,
            "run p:t 1  true 2, [object Object]",
        ),
    ] {
        let json = format!(r#"{{"overrides":{{"__overrides_unparsed__":{unparsed}}}}}"#);
        assert_eq!(
            super::printable_command(&task("t", None), &json).as_deref(),
            Some(printed),
            "{json}"
        );
    }
    for json in [
        r#"{"overrides":{}}"#,
        r#"{"overrides":{"__overrides_unparsed__":1}}"#,
    ] {
        assert_eq!(
            super::printable_command(&task("t", None), json),
            None,
            "{json}"
        );
    }
    assert_eq!(
        super::logged_command("run p:t --a", true),
        "\n\x1b[2m> \x1b[22m\x1b[2mnx run\x1b[22m p:t --a\n\n"
    );
    assert_eq!(
        super::logged_command("run p:t --a", false),
        "\n> nx run p:t --a\n\n"
    );
}

#[test]
fn rust_logs_run_commands_warnings_after_the_command() {
    let warning = |id: &str| {
        format!(
            "Option \"obj\" was not forwarded to the command for {id} because its value is an object or array. Use \"args\" to pass extra values to the command."
        )
    };
    let options = r#"{ "overrides": { "__overrides_unparsed__": [] }, "options": { "command": "echo hi", "obj": { "x": 1 } } }"#;
    for id in ["streamed", "quiet", "serve-streamed-here"] {
        let workspace = tempfile::tempdir().unwrap();
        let host = FakeHost {
            workspace: Some(workspace.path().into()),
            process_env: vars(&[("PATH", "/usr/bin:/bin")]),
            run_commands_options: HashMap::from([(id.to_string(), options.to_string())]),
            ..Default::default()
        };
        let host = run_on(host, Arc::default(), false, false, &[(id, NONE)], 1, false);
        let calls: Vec<(String, Value)> = host.calls.borrow().clone();
        let printed: Vec<Value> = calls
            .iter()
            .filter(|(k, p)| k == "log" || (k == "writeTaskOutput" && p["chunk"] != "hi\n"))
            .map(|(_, p)| p.get("chunk").cloned().unwrap_or_else(|| p.clone()))
            .collect();
        let logged = json!({ "message": warning(id), "error": false, "warning": true });
        let want = match id {
            "quiet" => vec![logged],
            _ => vec![
                json!(format!("\n> nx run {id}:t\n\n")),
                logged,
                json!("> echo hi\r\n\r\n"),
            ],
        };
        assert_eq!(printed, want, "{id}");
    }
}

#[test]
fn a_run_commands_task_fails_with_what_js_throws() {
    let ready_when = "ERROR: Bad executor config for run-commands - \"readyWhen\" can only be used when \"parallel=true\".";
    let schema = "Property 'parallel' does not match the schema. 'yes' should be a 'boolean'.";
    let cases = [
        // `runCommands` throws after the command and `normalizeOptions`' warning
        (
            r#"{ "commands": ["a"], "readyWhen": "up", "parallel": false, "obj": {} }"#,
            ready_when,
            format!("Error: {ready_when}"),
        ),
        // A `SchemaError` has no stack, and comes before the command
        (
            r#"{ "command": "echo", "parallel": "yes" }"#,
            schema,
            schema.to_string(),
        ),
    ];
    for (options, message, output) in cases {
        for id in ["streamed", "quiet", "serve-streamed-here"] {
            let workspace = tempfile::tempdir().unwrap();
            let input = format!(
                r#"{{ "overrides": {{ "__overrides_unparsed__": [] }}, "options": {options} }}"#
            );
            let host = FakeHost {
                workspace: Some(workspace.path().into()),
                process_env: vars(&[("PATH", "/usr/bin:/bin")]),
                run_commands_options: HashMap::from([(id.to_string(), input)]),
                ..Default::default()
            };
            let host = run_on(host, Arc::default(), false, false, &[(id, NONE)], 1, false);
            let calls: Vec<(String, Value)> = host.calls.borrow().clone();
            let printed: Vec<Value> = calls
                .iter()
                .filter(|(k, _)| k == "log" || k == "writeTaskOutput")
                .map(|(_, p)| p.get("chunk").cloned().unwrap_or_else(|| p.clone()))
                .collect();
            let mut want = vec![];
            if message == ready_when {
                if id != "quiet" {
                    want.push(json!(format!("\n> nx run {id}:t\n\n")));
                }
                want.push(json!({
                    "message": format!("Option \"obj\" was not forwarded to the command for {id} because its value is an object or array. Use \"args\" to pass extra values to the command."),
                    "error": false,
                    "warning": true
                }));
            }
            want.push(json!({ "message": message, "error": true }));
            assert_eq!(printed, want, "{id}");
            assert!(calls_of(&host, "printPlannedOutput").is_empty());
            if id == "serve-streamed-here" {
                assert_eq!(
                    calls_of(&host, "continuousTaskOutput"),
                    [json!({
                        "taskId": id, "code": 1, "terminalOutput": output,
                        "readinessFailure": null, "print": false, "writtenByChild": false
                    })]
                );
            } else {
                // As a noop's, its exit prints nothing
                let [post_run] = host.post_runs.take().try_into().unwrap();
                assert_eq!(post_run["exited"], Value::Null, "{id}");
                let result = &post_run["results"][0];
                assert_eq!(
                    (&result["code"], &result["terminalOutput"]),
                    (&json!(1), &json!(output)),
                    "{id}"
                );
            }
        }
    }
}

#[test]
fn a_run_commands_task_reports_a_missing_env_file_as_its_run_does() {
    for parallel in [false, true] {
        for id in ["streamed", "quiet", "serve-streamed-here"] {
            let workspace = tempfile::tempdir().unwrap();
            let missing = workspace.path().join("missing.env");
            let options = json!({
                "overrides": { "__overrides_unparsed__": [] },
                "options": { "commands": ["echo a", "echo b"], "parallel": parallel, "envFile": missing }
            });
            let host = FakeHost {
                workspace: Some(workspace.path().into()),
                process_env: vars(&[("PATH", "/usr/bin:/bin")]),
                run_commands_options: HashMap::from([(id.to_string(), options.to_string())]),
                ..Default::default()
            };
            let host = run_on(host, Arc::default(), false, false, &[(id, NONE)], 1, false);
            let calls: Vec<(String, Value)> = host.calls.borrow().clone();
            let message = format!(
                "ENOENT: no such file or directory, open '{}'",
                missing.display()
            );
            let mut want = vec![];
            if id != "quiet" {
                want.push(json!({ "chunk": format!("\n> nx run {id}:t\n\n"), "stderr": false }));
            }
            // Parallel commands build it in `runCommands`' `try`, serial ones in their run
            let (output, printed) = if parallel {
                let thrown = format!("ERROR: Something went wrong in run-commands - {message}");
                want.push(json!({ "message": thrown, "error": true }));
                (format!("Error: {thrown}"), false)
            } else {
                if id != "quiet" {
                    want.push(json!({ "chunk": message, "stderr": true }));
                }
                (message.clone(), true)
            };
            let printed_calls: Vec<Value> = calls
                .iter()
                .filter(|(k, _)| k == "log" || k == "writeTaskOutput")
                .map(|(_, p)| p.clone())
                .collect();
            assert_eq!(printed_calls, want, "{id} {parallel}");
            if id == "serve-streamed-here" {
                assert_eq!(
                    calls_of(&host, "continuousTaskOutput"),
                    [json!({
                        "taskId": id, "code": 1, "terminalOutput": output,
                        "readinessFailure": null, "print": printed, "writtenByChild": false
                    })]
                );
            } else {
                let [post_run] = host.post_runs.take().try_into().unwrap();
                let exited = if printed { json!(id) } else { Value::Null };
                assert_eq!(post_run["exited"], exited, "{id} {parallel}");
                let result = &post_run["results"][0];
                assert_eq!(
                    (&result["code"], &result["terminalOutput"]),
                    (&json!(1), &json!(output)),
                    "{id} {parallel}"
                );
            }
        }
    }
}

#[test]
fn a_missing_env_file_keeps_the_warnings_and_prefix_of_its_run() {
    let printed = |parallel: bool, env: &[(&str, &str)]| {
        let workspace = tempfile::tempdir().unwrap();
        let missing = workspace.path().join("missing.env");
        let options = json!({
            "overrides": { "__overrides_unparsed__": [] },
            "options": {
                "commands": ["echo a", "echo b"], "parallel": parallel,
                "envFile": missing, "obj": {}
            }
        });
        let mut process_env = vec![("PATH", "/usr/bin:/bin")];
        process_env.extend(env);
        let host = FakeHost {
            workspace: Some(workspace.path().into()),
            process_env: vars(&process_env),
            run_commands_options: HashMap::from([("streamed".into(), options.to_string())]),
            ..Default::default()
        };
        let host = run_on(
            host,
            Arc::default(),
            false,
            false,
            &[("streamed", NONE)],
            1,
            false,
        );
        let message = format!(
            "ENOENT: no such file or directory, open '{}'",
            missing.display()
        );
        let calls: Vec<Value> = host
            .calls
            .borrow()
            .iter()
            .filter(|(k, _)| k == "log" || k == "writeTaskOutput")
            .map(|(_, p)| p.clone())
            .collect();
        (calls, message)
    };
    // `runCommands` warns before its `try` builds the env
    let (calls, message) = printed(true, &[]);
    let warned = calls.iter().position(|c| c.to_string().contains("obj"));
    let thrown = calls
        .iter()
        .position(|c| c["message"].as_str().is_some_and(|m| m.ends_with(&message)));
    assert!(warned.is_some() && warned < thrown, "{calls:#?}");
    // `SeriallyRunningTasks` writes it through its prefixer
    let (calls, message) = printed(false, &[("NX_PREFIX_OUTPUT", "true")]);
    assert!(
        calls.contains(&json!({ "chunk": format!("streamed: {message}\n"), "stderr": false })),
        "{calls:#?}"
    );
}

#[test]
fn run_commands_throws_an_env_error_only_where_its_try_builds_the_env() {
    let (_, o) = configured(|c| c.pty_supported = true);
    let serve = o.task_idx("serve").unwrap();
    let thrown = |commands: usize, parallel: bool, is_last_task: bool| {
        let plan = TaskPlan::Commands(super::CommandsPlan {
            commands: vec!["true".into(); commands],
            headers: vec![String::new(); commands],
            cwd: String::new(),
            env: HashMap::new(),
            stream_output: false,
            parallel,
            tty: None,
            styles: Vec::new(),
            ready_when: Vec::new(),
            prefix: None,
            warnings: Vec::new(),
            env_error: Some("E".into()),
        });
        matches!(
            o.throw_env_error(serve, plan, is_last_task),
            TaskPlan::Thrown { .. }
        )
    };
    // A lone pty command
    assert!(thrown(1, false, true));
    assert!(!thrown(2, false, true));
    assert!(!thrown(1, false, false));
    // Parallel commands
    assert!(thrown(2, true, true));
    assert!(thrown(1, true, false));
}

#[test]
fn a_verbose_run_logs_the_env_error_before_run_commands_wraps_it() {
    let workspace = tempfile::tempdir().unwrap();
    let missing = workspace.path().join("missing.env");
    let options = json!({
        "overrides": { "__overrides_unparsed__": [] },
        "options": { "commands": ["echo a", "echo b"], "envFile": missing }
    });
    let host = FakeHost {
        workspace: Some(workspace.path().into()),
        process_env: vars(&[("PATH", "/usr/bin:/bin"), ("NX_VERBOSE_LOGGING", "true")]),
        run_commands_options: HashMap::from([("quiet".to_string(), options.to_string())]),
        ..Default::default()
    };
    let host = run_on(
        host,
        Arc::default(),
        false,
        false,
        &[("quiet", NONE)],
        1,
        false,
    );
    let message = format!(
        "ENOENT: no such file or directory, open '{}'",
        missing.display()
    );
    assert_eq!(
        calls_of(&host, "log"),
        [
            json!({ "message": format!("Error: {message}"), "error": true }),
            json!({
                "message": format!("Error: ERROR: Something went wrong in run-commands - {message}"),
                "error": true
            }),
        ]
    );
}

#[test]
fn a_streamed_run_commands_task_logs_its_command_after_start_tasks() {
    let workspace = tempfile::tempdir().unwrap();
    let host = FakeHost {
        workspace: Some(workspace.path().into()),
        process_env: vars(&[("PATH", "/usr/bin:/bin")]),
        run_commands_options: HashMap::from([(
            "streamed".to_string(),
            r#"{ "overrides": { "__overrides_unparsed__": ["--x"] }, "options": { "command": "echo hi" } }"#
                .to_string(),
        )]),
        ..Default::default()
    };
    let host = run_on(
        host,
        Arc::default(),
        false,
        false,
        &[("streamed", NONE)],
        1,
        false,
    );
    let calls: Vec<(String, Value)> = host.calls.borrow().clone();
    let started = calls.iter().position(|(k, _)| k == "startTasks").unwrap();
    let written: Vec<(usize, &Value)> = calls
        .iter()
        .enumerate()
        .filter(|(_, (k, _))| k == "writeTaskOutput")
        .map(|(i, (_, payload))| (i, payload))
        .collect();
    assert!(written[0].0 > started, "{calls:#?}");
    assert_eq!(
        written
            .iter()
            .map(|(_, w)| w["chunk"].clone())
            .collect::<Vec<_>>(),
        [
            json!("\n> nx run streamed:t --x\n\n"),
            // run-commands' own header, and the args it forwards
            json!("> echo hi --x\r\n\r\n"),
            json!("hi --x\n"),
        ]
    );
    assert_eq!(post_run_results(&host)["streamed"].0["status"], "success");
}

#[test]
fn plans_tasks_under_a_tui_js_holds_and_drops_what_its_panes_would_get() {
    let workspace = tempfile::tempdir().unwrap();
    let host = FakeHost {
        workspace: Some(workspace.path().into()),
        process_env: vars(&[("PATH", "/usr/bin:/bin")]),
        run_commands_options: HashMap::from([(
            "a".to_string(),
            r#"{ "overrides": { "__overrides_unparsed__": [] }, "options": { "command": "echo a", "obj": { "x": 1 } } }"#
                .to_string(),
        )]),
        ..Default::default()
    };
    let (host, mut o) = orchestrator(host, Arc::default(), false, false, &[("a", NONE)], 1, false);
    // No `AppLifeCycle` came with the TUI. JS's pane calls then reach no life
    // cycle that takes them
    Rc::get_mut(&mut o).unwrap().config.tui_enabled = true;
    block_on(async {
        o.init().await.unwrap();
        tokio::time::timeout(Duration::from_secs(10), o.run_loops(1, 0))
            .await
            .expect("the run finishes")
            .unwrap();
    });
    // Its warning went to the TUI's pane in JS
    assert_eq!(calls_of(&host, "log"), Vec::<Value>::new());
    let [post_run] = host.post_runs.take().try_into().unwrap();
    let result = &post_run["results"][0];
    assert_eq!(
        (&result["code"], &result["terminalOutput"]),
        (&json!(0), &json!("> echo a\r\n\r\na\n"))
    );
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

#[test]
fn a_legacy_fork_with_pipes_runs_as_any_other_fork_does() {
    let host = FakeHost {
        process_env: legacy_runner(),
        ..Default::default()
    };
    let host = run_on(
        host,
        Arc::default(),
        false,
        false,
        &[("fork", NONE)],
        1,
        false,
    );
    let result = &post_run_results(&host)["fork"].0;
    assert_eq!(result["code"], 3);
    let output = result["terminalOutput"].as_str().unwrap();
    assert!(
        output.contains("out\r\n\n") && output.contains("err\n"),
        "{output:?}"
    );
    assert_eq!(host.post_runs.borrow()[0]["exited"], "fork");
    // Only the legacy runner gives a fork a file to write
    let dir = tempfile::tempdir().unwrap();
    let tasks = [("fork-direct", NONE)];
    let host = run_on(
        FakeHost::default(),
        cache_in(&dir),
        false,
        false,
        &tasks,
        1,
        false,
    );
    assert_eq!(host.post_runs.borrow()[0]["exited"], "fork-direct");
}

#[test]
fn a_legacy_fork_without_pipes_writes_its_own_output_which_nx_reads() {
    let dir = tempfile::tempdir().unwrap();
    let host = FakeHost {
        process_env: legacy_runner(),
        ..Default::default()
    };
    let tasks = [
        ("fork-direct", NONE),
        ("fork-direct-streamed", NONE),
        ("fork-direct-ok", NONE),
    ];
    let host = run_on(host, cache_in(&dir), false, false, &tasks, 3, false);
    let results = post_run_results(&host);
    let quiet = "own stream= capture=true\n";
    let streamed = "own stream=true capture=true\n";
    assert_eq!(
        (
            &results["fork-direct"].0["code"],
            &results["fork-direct"].0["terminalOutput"]
        ),
        (&json!(3), &json!(quiet))
    );
    assert_eq!(
        results["fork-direct-streamed"].0["terminalOutput"],
        streamed
    );
    // Printed as it exits, as the host prints none of them
    let mut printed = calls_of(&host, "printTaskTerminalOutput");
    printed.sort_by_key(|p| p["taskId"].to_string());
    assert_eq!(
        printed,
        [
            json!({ "taskId": "fork-direct", "status": "failure", "terminalOutput": quiet }),
            json!({ "taskId": "fork-direct-ok", "status": "success", "terminalOutput": quiet }),
        ]
    );
    assert!(
        host.post_runs
            .borrow()
            .iter()
            .all(|p| p["exited"].is_null())
    );
    assert_eq!(calls_of(&host, "sendToParent").len(), 3);
    let written = calls_of(&host, "writeTaskOutput");
    assert!(
        written
            .iter()
            .any(|w| w.to_string().contains("run fork-direct-streamed:t")),
        "{written:?}"
    );
    // It streamed to Nx's own stdout, not through Nx
    assert!(
        !written
            .iter()
            .any(|w| w.to_string().contains("direct-marker")),
        "{written:?}"
    );
}

#[test]
fn a_legacy_fork_names_its_output_file_as_the_cache_does() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir(dir.path().join("terminalOutputs")).unwrap();
    // A trailing slash, which `getTaskOutputsPath`'s join drops
    let cache = Arc::new(FakeCache {
        directory: Some(format!("{}/", dir.path().display())),
        ..Default::default()
    });
    let host = FakeHost {
        process_env: legacy_runner(),
        ..Default::default()
    };
    let host = run_on(
        host,
        cache,
        false,
        false,
        &[("fork-direct", NONE)],
        1,
        false,
    );
    let result = &post_run_results(&host)["fork-direct"].0;
    assert_eq!(result["terminalOutput"], "own stream= capture=true\n");
}

#[test]
fn a_legacy_fork_that_cannot_start_prints_why() {
    let dir = tempfile::tempdir().unwrap();
    let host = FakeHost {
        process_env: legacy_runner(),
        ..Default::default()
    };
    let tasks = [("fork-direct-missing", NONE)];
    let host = run_on(host, cache_in(&dir), false, false, &tasks, 1, false);
    let [printed] = calls_of(&host, "printTaskTerminalOutput")
        .try_into()
        .unwrap();
    let output = printed["terminalOutput"].as_str().unwrap();
    assert!(
        output.starts_with("Error: spawn /nonexistent/node"),
        "{output:?}"
    );
    assert_eq!(post_run_results(&host)["fork-direct-missing"].0["code"], 1);

    // Streamed, the error goes out as the task's output, and is not printed
    let host = FakeHost {
        process_env: legacy_runner(),
        ..Default::default()
    };
    let tasks = [("fork-direct-streamed-missing", NONE)];
    let dir = tempfile::tempdir().unwrap();
    let host = run_on(host, cache_in(&dir), false, false, &tasks, 1, false);
    assert!(calls_of(&host, "printTaskTerminalOutput").is_empty());
    let written = calls_of(&host, "writeTaskOutput");
    assert!(
        written
            .iter()
            .any(|w| w.to_string().contains("Error: spawn /nonexistent/node")),
        "{written:?}"
    );
}

#[test]
fn a_legacy_fork_whose_output_file_cannot_be_read_fails_as_js_has_it() {
    let dir = tempfile::tempdir().unwrap();
    let host = FakeHost {
        process_env: legacy_runner(),
        ..Default::default()
    };
    let tasks = [
        ("fork-direct-unwritten", NONE),
        ("fork-direct-killed", NONE),
    ];
    let host = run_on(host, cache_in(&dir), false, false, &tasks, 2, false);
    let results = post_run_results(&host);
    let mut logged = calls_of(&host, "log");
    logged.sort_by_key(|l| l.to_string());
    let mut expected = vec![];
    for (id, code, signal) in [
        ("fork-direct-killed", 143, "SIGTERM"),
        ("fork-direct-unwritten", 3, "null"),
    ] {
        let path = dir.path().join("terminalOutputs").join(format!("h-{id}"));
        let error = format!(
            "ENOENT: no such file or directory, open '{}'",
            path.display()
        );
        let (result, _) = &results[id];
        assert_eq!(
            (&result["code"], &result["terminalOutput"]),
            (&json!(1), &json!(error))
        );
        expected.push(json!({
            "message": format!(
                "Unable to print terminal output for Task \"{id}\".\nTask failed with Exit Code {code} and Signal \"{signal}\".\n\nReceived error message:\n{error}"
            ),
            "error": false,
        }));
    }
    assert_eq!(logged, expected);
    assert!(calls_of(&host, "printTaskTerminalOutput").is_empty());
}

#[test]
fn a_fork_rust_cannot_plan_fails_with_why() {
    let cannot = |reason: &str| cannot_run_message("a", reason);
    let cases = [
        (
            Some(r#"{"target":"x"}"#),
            vec!["forkTaskGraph"],
            "forkTaskGraph failed".to_string(),
        ),
        (
            None,
            vec![],
            cannot("JSON cannot carry its overrides to a forked process"),
        ),
    ];
    for (message, failing_calls, why) in cases {
        let executor = Ok(Some("@nx/fake:exec".to_string()));
        let workspace = tempfile::tempdir().unwrap();
        let host = FakeHost {
            workspace: Some(workspace.path().into()),
            executor_names: HashMap::from([("a".into(), executor)]),
            fork_messages: message
                .map(|m| HashMap::from([("a".into(), m.into())]))
                .unwrap_or_default(),
            failing_calls,
            ..Default::default()
        };
        let host = run_on(host, Arc::default(), false, false, &[("a", NONE)], 1, false);
        host.log.take();
        let (result, _) = &post_run_results(&host)["a"];
        assert_eq!(result["status"], "failure", "{why}");
        let output = result["terminalOutput"].as_str().unwrap();
        assert!(output.contains(&why), "{output:?}");
    }
}

#[test]
fn a_legacy_forked_server_checks_readiness_in_the_env_it_starts_with() {
    let dir = tempfile::tempdir().unwrap();
    let id = "serve-direct";
    let inputs = json!({
        "overrides": {}, "configuration": "", "options": {},
        "readyWhen": { "url": "{env.FORCE_COLOR}" }, "runCommands": false, "schema": 0,
        "projectRoot": "", "projectName": id, "relativeCwd": "",
    });
    let schema: JsValue = serde_json::from_str(r#"{ "properties": {} }"#).unwrap();
    let inputs = ReadyWhenInputs::parse(&inputs.to_string(), &[Some(Arc::new(schema))]).unwrap();
    let host = FakeHost {
        process_env: legacy_runner(),
        fork_messages: HashMap::from([(id.into(), fork_message(id))]),
        fork_argv: fork_argv(&[id]),
        ready_when_inputs: HashMap::from([(id.into(), Arc::new(inputs))]),
        ..Default::default()
    };
    let tasks = [(id, NONE), ("slow", &["~serve-direct"][..])];
    let host = run_on(host, cache_in(&dir), false, false, &tasks, 1, false);
    // A fork that writes its own output gets no `FORCE_COLOR`
    let warning = unchecked_warning(
        "Task \"serve-direct\" has an invalid \"readyWhen\": \"{env.FORCE_COLOR}\" has no value.",
    );
    let errors = errors_logged(&host);
    assert!(errors.contains(&warning), "{errors:#?}");
}

#[test]
fn a_legacy_forked_server_starts_here_and_hands_on_the_output_it_wrote() {
    let dir = tempfile::tempdir().unwrap();
    let servers = ["serve-direct", "serve-direct-unwritten"];
    let host = FakeHost {
        process_env: legacy_runner(),
        fork_messages: servers.map(|id| (id.into(), fork_message(id))).into(),
        fork_argv: fork_argv(&servers),
        ..Default::default()
    };
    let tasks = [
        (servers[0], NONE),
        (servers[1], NONE),
        ("slow", &["~serve-direct", "~serve-direct-unwritten"][..]),
    ];
    let host = run_on(host, cache_in(&dir), false, false, &tasks, 2, false);
    let mut outputs = calls_of(&host, "continuousTaskOutput");
    outputs.sort_by_key(|o| o["taskId"].to_string());
    let output = |id: &str, terminal_output: &str| {
        json!({
            "taskId": id, "code": 3, "terminalOutput": terminal_output,
            "readinessFailure": null, "print": false, "writtenByChild": true
        })
    };
    let quiet = "own stream= capture=true\n";
    assert_eq!(outputs, [output(servers[0], quiet), output(servers[1], "")]);
    assert_eq!(
        calls_of(&host, "printTaskTerminalOutput"),
        [json!({ "taskId": servers[0], "status": "failure", "terminalOutput": quiet })]
    );
    let unable = calls_of(&host, "log");
    assert!(
        unable.iter().any(|l| l["message"]
            .as_str()
            .unwrap()
            .starts_with("Unable to print terminal output for Task \"serve-direct-unwritten\".\nTask failed with Exit Code 3 and Signal \"null\".")),
        "{unable:?}"
    );
}

#[test]
fn a_task_whose_dotenv_vault_rust_cannot_decrypt_fails_before_it_starts() {
    for id in ["a", "fork"] {
        let workspace = tempfile::tempdir().unwrap();
        std::fs::write(workspace.path().join(".env"), "A=1").unwrap();
        std::fs::write(workspace.path().join(".env.vault"), "").unwrap();
        let host = FakeHost {
            workspace: Some(workspace.path().into()),
            process_env: vars(&[("PATH", "/usr/bin:/bin"), ("DOTENV_KEY", "k")]),
            ..Default::default()
        };
        let (host, mut o) =
            orchestrator(host, Arc::default(), false, false, &[(id, NONE)], 1, false);
        Rc::get_mut(&mut o).unwrap().config.notify_task_pids = true;
        block_on(async {
            o.init().await.unwrap();
            o.run_loops(1, 0).await.unwrap();
        });
        let log = host.log.borrow().clone();
        assert!(
            !log.iter().any(|l| l.starts_with("taskProcessStarted")),
            "{log:#?}"
        );
        let (result, _) = &post_run_results(&host)[id];
        assert_eq!(result["status"], "failure");
        let output = result["terminalOutput"].as_str().unwrap();
        assert!(
            output.contains("does not decrypt dotenv vaults"),
            "{output:?}"
        );
    }
}

#[test]
fn a_task_whose_input_rust_cannot_read_fails_with_why() {
    let unparsed = r#"{"run":1,"overrides":{"__overrides_unparsed__":5}}"#;
    type Set = fn(&mut TaskStatic, &str);
    let cases: [(&str, Set, &str); 3] = [
        (
            "a",
            |s, _| s.run_commands_options = None,
            "JSON cannot carry its options exactly",
        ),
        (
            "a",
            |s, _| s.run_commands_options = Some(r#"{ "overrides": {}, "options": 5 }"#.into()),
            "JS spreads options that are not an object",
        ),
        // The overrides it prints
        (
            "fork-streamed",
            |s, m| s.fork_message = Some(m.into()),
            super::UNPARSED_NOT_SPREAD,
        ),
    ];
    for (id, set, reason) in cases {
        let workspace = tempfile::tempdir().unwrap();
        let host = FakeHost {
            workspace: Some(workspace.path().into()),
            ..Default::default()
        };
        let (host, mut o) =
            orchestrator(host, Arc::default(), false, false, &[(id, NONE)], 1, false);
        set(&mut Rc::get_mut(&mut o).unwrap().statics[0], unparsed);
        block_on(async {
            o.init().await.unwrap();
            o.run_loops(1, 0).await.unwrap();
        });
        let (result, _) = &post_run_results(&host)[id];
        assert_eq!(result["status"], "failure", "{id}");
        let output = result["terminalOutput"].as_str().unwrap();
        assert!(
            output.contains(&cannot_run_message(id, reason)),
            "{output:?}"
        );
    }
}

#[test]
fn a_server_whose_ready_when_rust_cannot_read_fails_with_why() {
    let reason = "Rust cannot read what its readyWhen reads exactly";
    let cannot_run = cannot_run_message("serve", reason);
    let executor_error = "Unable to resolve @nx/gone:serve.".to_string();
    for (rows, batch_info, printed) in [
        (false, Ok((false, false)), &cannot_run),
        (true, Ok((false, false)), &cannot_run),
        // `getReadyWhenInputs` throws as it reads the executor's schema
        (false, Err(executor_error.clone()), &executor_error),
        (true, Err(executor_error.clone()), &executor_error),
    ] {
        let rows = rows.then(|| Box::new(ServeElsewhere) as Box<dyn TaskRows>);
        let workspace = tempfile::tempdir().unwrap();
        let host = FakeHost {
            rows: RefCell::new(rows),
            ..planned_server(workspace.path(), json!({ "port": 0 }), SERVING)
        };
        let (host, mut o) = orchestrator(
            host,
            Arc::default(),
            false,
            false,
            &[("serve", NONE), ("slowest", &["~serve"])],
            1,
            false,
        );
        let serve = &mut Rc::get_mut(&mut o).unwrap().statics[0];
        serve.ready_when = None;
        serve.batch_info = batch_info;
        block_on(async {
            o.init().await.unwrap();
            o.run_loops(1, 1).await.unwrap();
            o.request_stop();
            o.cleanup().await.unwrap();
        });
        let [output] = calls_of(&host, "printTaskTerminalOutput")
            .try_into()
            .unwrap();
        assert_eq!(&output["terminalOutput"], printed);
        // Its waiter is skipped, which no lifecycle call reports
        let log = host.log.borrow().clone();
        assert!(!log.iter().any(|l| l.ends_with(" slowest")), "{log:#?}");
        let slowest = o.task_idx("slowest").unwrap();
        assert!(
            matches!(o.st().completed.get(&slowest), Some(TaskStatus::Skipped)),
            "{:?}",
            o.st().completed
        );
    }
}

#[test]
fn a_run_commands_task_forks_when_it_may_not_run_directly() {
    let host = FakeHost {
        process_env: vars(&[
            ("PATH", "/usr/bin:/bin"),
            ("NX_RUN_COMMANDS_DIRECTLY", "false"),
        ]),
        executor_names: HashMap::from([("a".into(), Ok(Some("nx:run-commands".into())))]),
        fork_messages: HashMap::from([("a".into(), fork_message("a"))]),
        fork_argv: fork_argv(&["a"]),
        ..Default::default()
    };
    let host = run_on(host, Arc::default(), false, false, &[("a", NONE)], 1, false);
    let result = &post_run_results(&host)["a"].0;
    assert_eq!(result["code"], 3);
    assert!(
        result["terminalOutput"]
            .as_str()
            .unwrap()
            .contains("out\r\n\n"),
        "{result}"
    );
}

#[test]
fn rust_plans_forks_with_the_task_graph_it_asks_for_once() {
    let workspace = tempfile::tempdir().unwrap();
    let script = r#"
        read -r line <&3
        [ "$line" = '{"target":"x","taskGraph":{"g":1}}' ] || exit 9
        [ "$NX_FORKED_TASK_EXECUTOR" = true ] || exit 8
        echo "forked $NX_TASK_TARGET_PROJECT"
    "#;
    let message = r#"{"target":"x"}"#.to_string();
    let host = FakeHost {
        workspace: Some(workspace.path().into()),
        fork_messages: HashMap::from([("a".into(), message.clone()), ("b".into(), message)]),
        fork_argv: ["/bin/sh", "-c", script].map(String::from).to_vec(),
        ..Default::default()
    };
    let host = run_on(
        host,
        Arc::default(),
        false,
        false,
        &[("a", NONE), ("b", NONE)],
        1,
        false,
    );
    let log = host.log.take();
    assert_eq!(
        log.iter()
            .filter(|l| l.starts_with("forkTaskGraph"))
            .count(),
        1,
        "{log:#?}"
    );
    let results = post_run_results(&host);
    for id in ["a", "b"] {
        let (result, _) = &results[id];
        assert_eq!(result["status"], "success", "{result}");
        assert_eq!(
            result["terminalOutput"],
            format!("forked {id}\n"),
            "{log:#?} {results:#?}"
        );
    }
}

#[test]
fn an_atomized_task_loads_its_target_groups_env_files() {
    let workspace = tempfile::tempdir().unwrap();
    std::fs::write(workspace.path().join(".env.e2e-ci"), "GROUP=g").unwrap();
    std::fs::write(workspace.path().join(".env.t"), "OWN=t").unwrap();
    let host = FakeHost {
        workspace: Some(workspace.path().into()),
        process_env: vars(&[("NX_LOAD_DOT_ENV_FILES", "true")]),
        hashing: Some(Arc::default()),
        env_owner_targets: HashMap::from([(
            "unhashed".to_string(),
            ("e2e-ci--a".to_string(), Some("e2e-ci".to_string())),
        )]),
        ..Default::default()
    };
    let hashing = host.hashing.clone().unwrap();
    run_on(
        host,
        Arc::default(),
        true,
        false,
        &[("unhashed", NONE)],
        1,
        false,
    );
    assert_eq!(
        hashing.envs.lock().unwrap()["unhashed"],
        vars(&[("GROUP", "g"), ("NX_LOAD_DOT_ENV_FILES", "true")])
    );
}

#[test]
fn a_task_whose_env_never_settles_fails() {
    let workspace = tempfile::tempdir().unwrap();
    std::fs::write(workspace.path().join(".env.t"), "AMP=$SET").unwrap();
    let host = FakeHost {
        workspace: Some(workspace.path().into()),
        process_env: vars(&[("SET", "$&"), ("NX_LOAD_DOT_ENV_FILES", "true")]),
        ..Default::default()
    };
    let host = run_on(
        host,
        Arc::default(),
        true,
        false,
        &[("app", NONE)],
        1,
        false,
    );
    // As `handleDiscreteWorkerFailure` fails a task whose `processTask` threw
    let (result, _) = &post_run_results(&host)["app"];
    assert_eq!(result["status"], "failure");
    assert_eq!(
        result["terminalOutput"],
        "Expanding AMP from its dotenv files never ends"
    );
}

#[test]
fn a_task_whose_env_never_settles_is_never_processed_in_js() {
    let workspace = tempfile::tempdir().unwrap();
    std::fs::write(workspace.path().join(".env.e2e-ci"), "AMP=$SET").unwrap();
    let host = FakeHost {
        workspace: Some(workspace.path().into()),
        process_env: vars(&[("SET", "$&"), ("NX_LOAD_DOT_ENV_FILES", "true")]),
        env_owner_targets: HashMap::from([(
            "b".to_string(),
            ("e2e-ci--a".to_string(), Some("e2e-ci".to_string())),
        )]),
        ..Default::default()
    };
    let (host, o) = orchestrator(
        host,
        Arc::default(),
        false,
        false,
        &[("a", NONE), ("b", NONE)],
        1,
        false,
    );
    block_on(async {
        o.init().await.unwrap();
        // As the continuous loop does, before any hash
        o.process_tasks(&[0, 1]);
        o.processed(0).await.unwrap();
        assert_eq!(
            o.processed(1).await.unwrap_err().to_string(),
            "Expanding AMP from its dotenv files never ends"
        );
    });
    // JS's `processTask` would expand it forever
    assert_eq!(*host.log.borrow(), ["init ", "processTasks a"]);
}

#[test]
fn a_batch_task_whose_env_never_settles_fails_the_run_before_the_batch_starts() {
    for do_not_skip_cache in [true, false] {
        let workspace = tempfile::tempdir().unwrap();
        std::fs::write(workspace.path().join(".env.e2e-ci"), "AMP=$SET").unwrap();
        let host = FakeHost {
            workspace: Some(workspace.path().into()),
            process_env: vars(&[("SET", "$&"), ("NX_LOAD_DOT_ENV_FILES", "true")]),
            hashing: Some(Arc::default()),
            env_owner_targets: HashMap::from([(
                "unhashed-bad".to_string(),
                ("e2e-ci--a".to_string(), Some("e2e-ci".to_string())),
            )]),
            ..Default::default()
        };
        let (host, o) = orchestrator(
            host,
            Arc::default(),
            true,
            false,
            &[("unhashed", NONE), ("unhashed-bad", NONE)],
            1,
            false,
        );
        let result = block_on(async {
            o.init().await.unwrap();
            o.apply_from_cache_or_run_batch(do_not_skip_cache, batch_of(&[0, 1]), 0)
                .await
        });
        assert_eq!(
            result.unwrap_err().to_string(),
            "Expanding AMP from its dotenv files never ends"
        );
        assert!(calls_of(&host, "startBatch").is_empty());
    }
}

#[test]
fn a_task_hashed_in_rust_whose_env_never_settles_fails_the_run() {
    let workspace = tempfile::tempdir().unwrap();
    std::fs::write(workspace.path().join(".env.e2e-ci"), "AMP=$SET").unwrap();
    let host = FakeHost {
        workspace: Some(workspace.path().into()),
        process_env: vars(&[("SET", "$&"), ("NX_LOAD_DOT_ENV_FILES", "true")]),
        hashing: Some(Arc::default()),
        env_owner_targets: HashMap::from([(
            "unhashed-bad".to_string(),
            ("e2e-ci--a".to_string(), Some("e2e-ci".to_string())),
        )]),
        ..Default::default()
    };
    let (host, o) = orchestrator(
        host,
        Arc::default(),
        true,
        false,
        &[("unhashed", NONE), ("unhashed-bad", NONE)],
        1,
        false,
    );
    let result = block_on(async {
        o.init().await.unwrap();
        tokio::time::timeout(Duration::from_secs(10), o.run_loops(1, 0))
            .await
            .expect("the run finishes")
    });
    // As `getTaskSpecificEnv` throws out of JS's coordinator loop
    assert_eq!(
        result.unwrap_err().to_string(),
        "Expanding AMP from its dotenv files never ends"
    );
    // JS's `processTask` would expand it forever
    let log = host.log.borrow();
    assert!(
        !log.iter().any(|l| l.starts_with("processTasks")),
        "{log:#?}"
    );
}

#[test]
fn a_hashed_task_hashes_in_rust_again_only_when_asked_to() {
    let host = FakeHost {
        hashing: Some(Arc::default()),
        ..Default::default()
    };
    let (host, o) = orchestrator(
        host,
        Arc::default(),
        true,
        false,
        &[("unhashed", NONE)],
        1,
        false,
    );
    block_on(async {
        o.init().await.unwrap();
        o.hash_tasks(&[0], false).await.unwrap();
        o.hash_tasks(&[0], false).await.unwrap();
        // As after a batch, once its dependencies' outputs are on disk
        o.hash_tasks(&[0], true).await.unwrap();
    });
    let hashed = host
        .log
        .borrow()
        .iter()
        .filter(|c| c.starts_with("setTaskHashes"))
        .count();
    assert_eq!(hashed, 2);
    assert!(!host.log.borrow().iter().any(|c| c.starts_with("hashTasks")));
}

fn batch_of(tasks: &[TaskIdx]) -> super::batch::BatchGraph {
    super::batch::BatchGraph {
        id: "exec 1".into(),
        executor_name: "exec".into(),
        tasks: tasks.to_vec(),
        dependencies: vec![vec![]; tasks.len()],
        continuous_dependencies: vec![vec![]; tasks.len()],
        roots: tasks.to_vec(),
    }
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

#[test]
fn a_forked_executor_is_told_what_to_run_and_its_messages_go_to_the_parent() {
    let host = run_on(
        FakeHost::default(),
        Arc::default(),
        false,
        false,
        &[("fork", NONE)],
        1,
        false,
    );
    let results = post_run_results(&host);
    let result = &results["fork"].0;
    assert_eq!(
        (&result["status"], &result["code"]),
        (&json!("failure"), &json!(3))
    );
    let output = result["terminalOutput"].as_str().unwrap();
    assert!(
        output.contains("out\r\n\n") && output.contains("err\n"),
        "{output:?}"
    );
    assert_eq!(
        calls_of(&host, "sendToParent"),
        [json!({ "message": r#"{"custom":1}"# })]
    );
    // Printed once it exits, as it streamed nothing
    assert!(calls_of(&host, "writeTaskOutput").is_empty());
    assert_eq!(host.post_runs.borrow()[0]["exited"], "fork");
}

#[test]
fn a_fork_on_a_pty_has_it_as_its_terminal_and_its_channel_on_fd3() {
    let _real_pty = crate::native::pseudo_terminal::pseudo_terminal::lock_real_pty();
    let host = run_on(
        FakeHost::default(),
        Arc::default(),
        false,
        false,
        &[("fork-pty", NONE)],
        1,
        false,
    );
    let results = post_run_results(&host);
    let result = &results["fork-pty"].0;
    assert_eq!(result["code"], 3);
    let output = result["terminalOutput"].as_str().unwrap();
    assert!(
        output.starts_with("> nx run fork-pty:t") && output.contains("on-its-tty\r\n"),
        "{output:?}"
    );
    assert_eq!(
        calls_of(&host, "sendToParent"),
        [json!({ "message": r#"{"custom":1}"# })]
    );
    assert!(calls_of(&host, "exitProcess").is_empty());
}

#[test]
fn nx_exits_with_a_pty_fork_a_signal_ended() {
    let _real_pty = crate::native::pseudo_terminal::pseudo_terminal::lock_real_pty();
    let host = run_on(
        FakeHost::default(),
        Arc::default(),
        false,
        false,
        &[("fork-pty-interrupted", NONE)],
        1,
        false,
    );
    assert_eq!(calls_of(&host, "exitProcess"), [json!({ "code": 130 })]);
    // What it sent before it went still reaches the parent
    assert_eq!(
        calls_of(&host, "sendToParent"),
        [json!({ "message": r#"{"custom":2}"# })]
    );
}

#[test]
fn a_planned_task_in_an_invocation_loop_is_reported_once_it_has_started() {
    use crate::native::tasks::task_invocation_tracker::tests::{ROOT_PID, in_memory_db, tracker};
    let db = in_memory_db();
    // A parent nx process runs `b` already
    let parent = 7;
    tracker(&db, vec![ROOT_PID])
        .register_task(parent, "b".into(), String::new())
        .unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let host = FakeHost {
        tracker: RefCell::new(Some(tracker(&db, vec![ROOT_PID, parent]))),
        workspace: Some(workspace.path().into()),
        run_commands_options: HashMap::from([(
            "b".to_string(),
            r#"{ "overrides": {}, "options": { "command": "true" } }"#.to_string(),
        )]),
        ..Default::default()
    };
    let host = run_on(
        host,
        Arc::default(),
        false,
        false,
        &[("a", NONE), ("b", NONE)],
        1,
        false,
    );
    let log = host.log.borrow().clone();
    assert!(
        position(&log, "startTasks b") < position(&log, "reportInvocationLoop b"),
        "{log:#?}"
    );
    let [report] = calls_of(&host, "reportInvocationLoop").try_into().unwrap();
    assert_eq!(report["chain"], json!(["b"]));
    assert!(position(&log, "reportInvocationLoop b") < position(&log, "exitProcess "));
    assert_eq!(calls_of(&host, "exitProcess"), [json!({ "code": 1 })]);
}

#[test]
fn a_continuous_dependency_runs_here_until_nothing_needs_it() {
    let host = run_on(
        FakeHost::default(),
        Arc::default(),
        false,
        false,
        &[("serve", NONE), ("app", &["~serve"]), ("slowest", NONE)],
        2,
        false,
    );
    let log = host.log.borrow().clone();
    // Not at the end of the run: `slowest` still runs
    assert!(
        position(&log, "continuousTaskOutput serve") < position(&log, "postRunSteps slowest"),
        "{log:#?}"
    );
    let [output] = calls_of(&host, "continuousTaskOutput").try_into().unwrap();
    assert_eq!(output["taskId"], "serve");
    assert!(
        output["terminalOutput"]
            .as_str()
            .unwrap()
            .starts_with("> echo serving; sleep 30\r\n\r\nserving\n"),
        "{output}"
    );
    assert_eq!(output["code"], 143);
    let results = post_run_results(&host);
    assert_eq!(results["app"].0["code"], 0);
}

#[test]
fn the_end_of_a_run_waits_for_a_killed_server_to_leave_its_output() {
    let host = FakeHost {
        continuous_output_delay: Duration::from_millis(300),
        ..Default::default()
    };
    let host = run_on(
        host,
        Arc::default(),
        false,
        false,
        &[("serve", NONE), ("app", NONE)],
        2,
        false,
    );
    let log = host.log.borrow().clone();
    assert!(
        log.contains(&"continuousTaskOutput-done serve".to_string()),
        "{log:#?}"
    );
}

#[test]
fn a_planned_server_warns_it_is_unchecked_once_it_has_started() {
    // As a pty opens off this thread, the start yields before the process
    let host = FakeHost {
        slow_calls: vec![("startTasks", Duration::from_millis(50))],
        ..Default::default()
    };
    let host = run_on(
        host,
        Arc::default(),
        false,
        false,
        &[("serve-unchecked", NONE), ("app", &["~serve-unchecked"])],
        1,
        false,
    );
    let log = host.log.borrow().clone();
    let [warning] = errors_logged(&host).try_into().unwrap();
    // The TUI drops what is appended to a pane before the process starts
    assert!(
        position(&log, "taskProcessStarted serve-unchecked") < logged_at(&host, &warning),
        "{log:#?}"
    );
}

#[test]
fn a_server_killed_while_it_starts_does_not_keep_running() {
    let host = FakeHost {
        slow_calls: vec![("startTasks", Duration::from_millis(200))],
        ..Default::default()
    };
    let started = std::time::Instant::now();
    run_on(
        host,
        Arc::default(),
        false,
        false,
        &[("serve-streamed", NONE), ("app", &["~serve-streamed"])],
        1,
        false,
    );
    // Its 30s sleep would hold the runtime's end
    assert!(started.elapsed() < Duration::from_secs(3));
}

/// Runs `serve-unchecked`, needed by `app`, until the run ends or fails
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
                let runs: Vec<_> = o.st.borrow().continuous_runs.values().cloned().collect();
                tokio::time::timeout(Duration::from_secs(3), futures::future::join_all(runs))
                    .await
                    .expect("its run ends");
            }
        }
        result
    });
    (host, result)
}

#[test]
fn a_planned_server_whose_start_then_fails_is_killed() {
    let started = std::time::Instant::now();
    let (host, result) = run_ready_on_start_server(FakeHost {
        failing_calls: vec!["setTaskReadiness"],
        ..Default::default()
    });
    assert!(result.is_err());
    assert!(started.elapsed() < Duration::from_secs(3));
    let [output] = calls_of(&host, "continuousTaskOutput").try_into().unwrap();
    assert_eq!(output["code"], 143);
    // Released by its run, as it ends
    let log = host.log.borrow().clone();
    assert!(
        log.contains(&"releaseRow serve-ready-on-start".to_string()),
        "{log:#?}"
    );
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

#[test]
fn rust_probes_a_server_and_records_its_readiness() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let (life_cycles, heard) = super::super::life_cycles::tests::hearing();
    let host = run_probed_server(
        FakeHost {
            life_cycles: Some(life_cycles),
            ..Default::default()
        },
        json!({ "port": port, "host": "127.0.0.1", "timeout": 5000, "interval": 20 }),
        async |host, _| logged(host, "publishReadiness serve").await,
    );
    assert_eq!(
        calls_of(&host, "setTaskReadiness"),
        [
            json!({ "taskId": "serve", "status": 0 }),
            json!({ "taskId": "serve", "status": 1 })
        ]
    );
    // Only Ready reaches them; the life cycles have no use for Pending
    assert!(heard.lock().unwrap().contains(&"ready serve".to_string()));
}

#[test]
fn a_waited_server_s_failed_check_reaches_the_task_results_with_its_reason() {
    use super::super::life_cycles::{NativeLifeCycles, NativeLifeCyclesOptions};
    let dir = tempfile::tempdir().unwrap();
    let life_cycles = NativeLifeCycles::new(
        NativeLifeCyclesOptions {
            run_information_path: dir.path().join("run.json").to_string_lossy().into(),
            command: "nx run serve".into(),
            verbose: false,
            timings: false,
            profile_file: None,
        },
        None,
    );
    life_cycles.collect_task_results();
    let port = std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    run_probed_server(
        FakeHost {
            life_cycles: Some(life_cycles.set.clone()),
            waited_producers: HashSet::from(["serve".to_string()]),
            ..Default::default()
        },
        json!({ "port": port, "host": "127.0.0.1", "timeout": 200, "interval": 20 }),
        async |host, _| logged(host, "publishReadiness serve").await,
    );
    let results = life_cycles.take_task_results();
    let serve = results.iter().find(|r| r.task_id == "serve").unwrap();
    assert_eq!((serve.status.as_str(), serve.code), ("failure", 1));
    assert!(
        serve
            .terminal_output
            .as_deref()
            .is_some_and(|o| !o.is_empty()),
        "{:?}",
        serve.terminal_output
    );
}

#[test]
fn a_probe_that_times_out_fails_the_check() {
    let port = std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let host = run_probed_server(
        FakeHost::default(),
        json!({ "port": port, "host": "127.0.0.1", "timeout": 200, "interval": 20 }),
        async |host, _| logged(host, "publishReadiness serve").await,
    );
    assert_eq!(
        calls_of(&host, "setTaskReadiness"),
        [
            json!({ "taskId": "serve", "status": 0 }),
            json!({ "taskId": "serve", "status": 2 })
        ]
    );
}

#[test]
fn a_signal_reaches_the_server_here() {
    use tokio::io::AsyncWriteExt;
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("ready.sock").to_string_lossy().to_string();
    let host = FakeHost {
        workspace: Some(dir.path().into()),
        ready_signal_socket: Some(Ok(path.clone())),
        run_commands_options: HashMap::from([(
            "serve".to_string(),
            r#"{ "overrides": {}, "options": { "command": "echo \"$NX_READY_SIGNAL_SOCKET $NX_READY_SIGNAL_TASK\"; sleep 30" } }"#.to_string(),
        )]),
        ..Default::default()
    };
    let socket = path.clone();
    let host = run_probed_server(
        host,
        json!({ "signal": true, "timeout": 5000 }),
        async move |host, o| {
            let message = json!({
                "type": "TO_PARENT_FROM_CHILDREN",
                "message": { "type": "nx-ready-signal:ready", "taskId": "serve", "url": "http://ready.test:1/" },
            })
            .to_string();
            let mut client = tokio::net::UnixStream::connect(&socket).await.unwrap();
            let frame = format!("NX_MSG_{}:{message}", message.len());
            client.write_all(frame.as_bytes()).await.unwrap();
            logged(host, "publishReadiness serve").await;
            assert_eq!(
                o.st.borrow().ready_urls.get("serve").map(String::as_str),
                Some("http://ready.test:1/")
            );
        },
    );
    let [output] = calls_of(&host, "continuousTaskOutput").try_into().unwrap();
    let output = output["terminalOutput"].as_str().unwrap();
    assert!(output.contains(&format!("\n{path} serve\n")), "{output:?}");
    assert_eq!(
        calls_of(&host, "setTaskReadiness"),
        [
            json!({ "taskId": "serve", "status": 0 }),
            json!({ "taskId": "serve", "status": 1 })
        ]
    );
    assert!(!std::path::Path::new(&path).exists());
}

/// `serve` printed nothing: its command never ran
fn assert_never_started(host: &FakeHost) {
    let calls = format!("{:?}", host.calls.borrow());
    assert!(!calls.contains("serving"), "{calls}");
}

#[test]
fn a_server_whose_signal_socket_failed_never_starts() {
    let host = FakeHost {
        ready_signal_socket: Some(Err("No socket for you.".into())),
        ..Default::default()
    };
    let host = run_probed_server(
        host,
        json!({ "signal": true, "timeout": 5000 }),
        async |_, _| {},
    );
    assert_never_started(&host);
    let printed = calls_of(&host, "printTaskTerminalOutput");
    assert!(
        printed[0].to_string().contains("No socket for you."),
        "{printed:#?}"
    );
}

#[test]
fn a_server_whose_signal_socket_cannot_listen_never_starts() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir
        .path()
        .join("missing/ready.sock")
        .to_string_lossy()
        .to_string();
    let host = FakeHost {
        ready_signal_socket: Some(Ok(path.clone())),
        ..Default::default()
    };
    let host = run_probed_server(
        host,
        json!({ "signal": true, "timeout": 5000 }),
        async |_, _| {},
    );
    assert_never_started(&host);
    let printed = calls_of(&host, "printTaskTerminalOutput");
    assert!(
        printed[0].to_string().contains(&format!("listen {path}: ")),
        "{printed:#?}"
    );
}

#[test]
fn a_stop_cancels_a_probe_here() {
    let workspace = tempfile::tempdir().unwrap();
    let pidfile = workspace.path().join("pid");
    let check = format!("echo $$ > '{}'; exec sleep 30", pidfile.display());
    let started = std::time::Instant::now();
    let host = run_probed_server(
        FakeHost {
            workspace: Some(workspace.path().into()),
            ..Default::default()
        },
        json!({ "command": check, "timeout": 60000 }),
        async |_, _| {
            while !pidfile.exists() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        },
    );
    assert!(started.elapsed() < Duration::from_secs(10));
    let pid: i32 = std::fs::read_to_string(&pidfile)
        .unwrap()
        .trim()
        .parse()
        .unwrap();
    let alive = nix::sys::signal::kill(nix::unistd::Pid::from_raw(pid), None).is_ok();
    assert!(!alive, "the check still runs");
    assert_eq!(
        calls_of(&host, "setTaskReadiness"),
        [json!({ "taskId": "serve", "status": 0 })]
    );
}

#[test]
fn a_stop_during_a_start_leaves_no_probe_to_run() {
    let workspace = tempfile::tempdir().unwrap();
    let attempts = workspace.path().join("attempts");
    let check = format!("echo x >> '{}'; false", attempts.display());
    let host = FakeHost {
        workspace: Some(workspace.path().into()),
        slow_calls: vec![("startTasks", Duration::from_millis(500))],
        ready_whens: HashMap::from([(
            "serve-streamed".to_string(),
            json!({ "command": check, "timeout": 3000, "interval": 20 }),
        )]),
        ..Default::default()
    };
    let (host, o) = orchestrator(
        host,
        Arc::default(),
        false,
        false,
        &[("serve-streamed", NONE), ("slowest", &["~serve-streamed"])],
        1,
        false,
    );
    block_on(async {
        o.init().await.unwrap();
        let stop = async {
            logged(&host, "startTasks serve-streamed").await;
            o.request_stop();
            o.cleanup().await.unwrap();
            // Past the start's return, where a probe would begin
            tokio::time::sleep(Duration::from_secs(1)).await;
        };
        let (ran, ()) = futures::join!(
            tokio::time::timeout(Duration::from_secs(10), o.run_loops(1, 1)),
            stop
        );
        ran.expect("the run finishes").unwrap();
    });
    assert!(!attempts.exists());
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
    let inputs = ReadyWhenInputs::parse(&inputs, &[Some(Arc::new(schema))]).unwrap();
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

#[test]
fn a_command_check_here_reads_the_options_in_js_order_after_their_warnings() {
    let workspace = tempfile::tempdir().unwrap();
    let file = workspace.path().join("options.json");
    let check = format!("printf %s \"$NX_TASK_OPTIONS\" > '{}'", file.display());
    let host = planned_server(
        workspace.path(),
        json!({ "command": check, "interval": 20 }),
        r#"{ "command": "echo serving; sleep 30", "color": true, "cwd": "." }"#,
    );
    let host = run_server(host, async |host, _| {
        logged(host, "publishReadiness serve").await
    });
    assert_eq!(
        std::fs::read_to_string(&file).unwrap(),
        r#"{"command":"echo serving; sleep 30","color":true,"cwd":"."}"#
    );
    assert_eq!(
        calls_of(&host, "log"),
        [json!({
            "message": "Option \"color\" is deprecated: Use FORCE_COLOR.",
            "error": false,
            "warning": true,
        })]
    );
    let log = host.log.borrow();
    assert!(position(&log, "log ") < position(&log, "startTasks serve"));
}

#[test]
fn a_run_commands_check_here_reads_the_env_its_command_runs_with() {
    let workspace = tempfile::tempdir().unwrap();
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let options =
        format!(r#"{{ "command": "echo serving; sleep 30", "env": {{ "PORT": "{port}" }} }}"#);
    let host = planned_server(
        workspace.path(),
        json!({ "port": "{env.PORT}", "host": "127.0.0.1", "interval": 20 }),
        &options,
    );
    let host = run_server(host, async |host, _| {
        logged(host, "publishReadiness serve").await
    });
    assert_eq!(
        calls_of(&host, "setTaskReadiness").last(),
        Some(&json!({ "taskId": "serve", "status": 1 }))
    );
}

#[test]
fn a_server_whose_options_js_rejects_fails_before_it_starts() {
    let workspace = tempfile::tempdir().unwrap();
    let host = planned_server(
        workspace.path(),
        json!({ "port": 4999 }),
        r#"{ "command": "echo serving; sleep 30", "color": true, "port": "near" }"#,
    );
    let host = run_server(host, async |_, _| {});
    let log = host.log.borrow().clone();
    assert!(position(&log, "log ") < position(&log, "printTaskTerminalOutput serve"));
    let printed = calls_of(&host, "printTaskTerminalOutput");
    assert!(
        printed[0]
            .to_string()
            .contains("Property 'port' does not match the schema"),
        "{printed:#?}"
    );
}

#[test]
fn an_invalid_ready_when_leaves_a_server_planned_here_unchecked() {
    let workspace = tempfile::tempdir().unwrap();
    let host = planned_server(
        workspace.path(),
        json!({ "url": "{env.NX_NO_URL}" }),
        SERVING,
    );
    let warning = unchecked_warning(
        "Task \"serve\" has an invalid \"readyWhen\": \"{env.NX_NO_URL}\" has no value.",
    );
    let host = run_server(host, async |host, _| logged_message(host, &warning).await);
    assert_eq!(errors_logged(&host), [warning]);
    assert!(calls_of(&host, "setTaskReadiness").is_empty());
}

#[test]
fn a_waited_server_whose_ready_when_is_invalid_fails_before_it_starts() {
    let workspace = tempfile::tempdir().unwrap();
    let host = FakeHost {
        waited_producers: HashSet::from(["serve".to_string()]),
        ..planned_server(
            workspace.path(),
            json!({ "url": "{env.NX_NO_URL}" }),
            SERVING,
        )
    };
    let host = run_server(host, async |_, _| {});
    let [printed] = calls_of(&host, "printTaskTerminalOutput")
        .try_into()
        .unwrap();
    assert_eq!(
        printed["terminalOutput"],
        "Task \"serve\" has an invalid \"readyWhen\": \"{env.NX_NO_URL}\" has no value."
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
        producer_waits: HashMap::from([(
            "elsewhere".to_string(),
            ProducerWait::Invalid {
                message: "The wait was reached.".to_string(),
                invalid_ready_when: false,
                row_wait: ReadyWait {
                    timeout: Duration::from_secs(1),
                    timeout_message: String::new(),
                },
            },
        )]),
        ..planned_server(workspace, ready_when, SERVING)
    };
    run_server(host, async |_, _| {})
}

#[test]
fn a_server_whose_check_reads_an_env_it_cannot_build_fails_before_its_wait() {
    let workspace = tempfile::tempdir().unwrap();
    let missing = workspace.path().join("missing.env");
    let options = format!(
        r#"{{ "command": "echo serving; sleep 30", "envFile": "{}" }}"#,
        missing.display()
    );
    // Not waited: only an `InvalidReadyWhenError` is survived
    let host = FakeHost {
        ready_producers: HashMap::from([("serve".to_string(), vec!["elsewhere".to_string()])]),
        producer_waits: HashMap::from([(
            "elsewhere".to_string(),
            ProducerWait::Invalid {
                message: "The wait was reached.".to_string(),
                invalid_ready_when: false,
                row_wait: ReadyWait {
                    timeout: Duration::from_secs(1),
                    timeout_message: String::new(),
                },
            },
        )]),
        ..planned_server(
            workspace.path(),
            json!({ "url": "http://localhost:{env.PORT}" }),
            &options,
        )
    };
    let host = run_server(host, async |_, _| {});
    let [printed] = calls_of(&host, "printTaskTerminalOutput")
        .try_into()
        .unwrap();
    assert_eq!(
        printed["terminalOutput"],
        format!(
            "ENOENT: no such file or directory, open '{}'",
            missing.display()
        )
    );
}

#[test]
fn a_waited_server_whose_check_fails_even_with_a_url_fails_before_its_wait() {
    let workspace = tempfile::tempdir().unwrap();
    let host = waiting_on_a_url_producer(
        workspace.path(),
        json!({ "url": "{env.NX_READY_URL}{env.NX_NO_URL}" }),
        true,
    );
    let [printed] = calls_of(&host, "printTaskTerminalOutput")
        .try_into()
        .unwrap();
    // The error with a URL, as JS throws the last
    assert_eq!(
        printed["terminalOutput"],
        "Task \"serve\" has an invalid \"readyWhen\": \"{env.NX_NO_URL}\" has no value."
    );
}

#[test]
fn a_waited_server_whose_check_passes_with_a_url_waits_for_it() {
    let workspace = tempfile::tempdir().unwrap();
    let host = waiting_on_a_url_producer(
        workspace.path(),
        json!({ "url": "{env.NX_READY_URL}" }),
        true,
    );
    let [printed] = calls_of(&host, "printTaskTerminalOutput")
        .try_into()
        .unwrap();
    assert_eq!(printed["terminalOutput"], "The wait was reached.");
}

#[test]
fn an_unwaited_server_whose_check_fails_still_waits() {
    let workspace = tempfile::tempdir().unwrap();
    let host =
        waiting_on_a_url_producer(workspace.path(), json!({ "url": "{env.NX_NO_URL}" }), false);
    let [printed] = calls_of(&host, "printTaskTerminalOutput")
        .try_into()
        .unwrap();
    assert_eq!(printed["terminalOutput"], "The wait was reached.");
}

#[test]
fn a_server_planned_here_that_picks_its_port_is_ready_once_started() {
    let workspace = tempfile::tempdir().unwrap();
    let host = planned_server(workspace.path(), json!({ "port": 0 }), SERVING);
    let host = run_server(host, async |host, _| {
        logged(host, "publishReadiness serve").await
    });
    assert_eq!(
        calls_of(&host, "setTaskReadiness"),
        [json!({ "taskId": "serve", "status": 1 })]
    );
}

#[test]
fn a_shared_server_whose_option_defaults_nest_deeper_than_serde_reads_fails_with_why() {
    let workspace = tempfile::tempdir().unwrap();
    // Each level of `a` gets the default `b`, 110 deep
    let deep_default = "{\"b\":".repeat(110) + "1" + &"}".repeat(110);
    let schema = format!(
        r##"{{ "definitions": {{ "node": {{ "type": "object", "properties": {{
                 "a": {{ "$ref": "#/definitions/node" }},
                 "b": {{ "type": "object", "default": {deep_default} }} }} }} }},
             "properties": {{ "a": {{ "$ref": "#/definitions/node" }} }} }}"##
    );
    let options = format!(
        r#"{{ "a": {}{{}}{} }}"#,
        "{\"a\":".repeat(60),
        "}".repeat(60)
    );
    // Read here through the shared check, which plans nothing
    let host = FakeHost {
        rows: RefCell::new(Some(Box::new(ServeElsewhere))),
        ..planned_server_with_schema(workspace.path(), json!({ "port": 4999 }), &options, &schema)
    };
    let host = run_server(host, async |_, _| {});
    assert_cannot_run(&host, "its options nest deeper than Rust reads");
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

#[test]
fn a_server_whose_options_rust_does_not_mirror_fails_with_why() {
    let workspace = tempfile::tempdir().unwrap();
    let host = planned_server_with_schema(
        workspace.path(),
        json!({ "port": 0 }),
        SERVING,
        r#"{ "properties": 5 }"#,
    );
    let host = run_server(host, async |_, _| {});
    assert_cannot_run(&host, "JS reads properties that are not an object");
}

#[test]
fn a_server_given_no_signal_socket_never_starts() {
    let host = run_probed_server(
        FakeHost::default(),
        json!({ "signal": true, "timeout": 5000 }),
        async |_, _| {},
    );
    assert_never_started(&host);
    let printed = calls_of(&host, "printTaskTerminalOutput");
    assert!(
        printed[0]
            .to_string()
            .contains("Nx gave this run no socket for ready signals"),
        "{printed:#?}"
    );
}

#[test]
fn parses_the_ready_when_inputs_js_sends() {
    // `native-task-orchestrator.spec.ts` checks JS sends this
    let json = include_str!("../fixtures/ready-when-inputs.json");
    let schema: JsValue = serde_json::from_str(r#"{ "properties": {} }"#).unwrap();
    let inputs = ReadyWhenInputs::parse(json, &[Some(Arc::new(schema))]).unwrap();
    let (_, o) = orchestrator(
        FakeHost::default(),
        Arc::default(),
        false,
        false,
        &[("serve", NONE)],
        1,
        false,
    );
    // Its options, configuration and overrides merged
    let serve = o.task_idx("serve").unwrap();
    let data = block_on(o.ready_when_data(serve, &inputs))
        .unwrap()
        .unwrap();
    let check = ready_when::normalize(&inputs.config, "serve", &data, Ok(&HashMap::new()))
        .unwrap()
        .unwrap()
        .check;
    assert!(
        matches!(check, ready_when::ReadyCheck::Port { port: 4300, .. }),
        "{check:?}"
    );
}

#[test]
fn rust_parses_no_ready_when_whose_fallbacks_nest_deeper_than_it_reads() {
    let input = |port: String| {
        let config = json!({ "port": port }).to_string();
        let json = format!(
            r#"{{ "overrides": {{}}, "options": {{}}, "readyWhen": {config}, "runCommands": true,
                 "schema": 0, "projectRoot": "", "projectName": "serve", "relativeCwd": "" }}"#
        );
        ReadyWhenInputs::parse(&json, &[Some(Arc::new(JsValue::Null))])
    };
    let nested = |depth: usize| "{options.unset ?? ".repeat(depth) + "4200" + &"}".repeat(depth);
    assert!(input(nested(64)).is_some());
    assert!(input(nested(65)).is_none());
}

#[test]
fn a_server_planned_here_is_ready_once_its_log_matches() {
    let workspace = tempfile::tempdir().unwrap();
    let host = planned_server(
        workspace.path(),
        json!({ "logMatches": ["serving"] }),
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

#[test]
fn a_server_planned_here_prints_its_command_before_a_hold_on_it() {
    let workspace = tempfile::tempdir().unwrap();
    // Fails soon, so the run ends
    let mut host = planned_server(
        workspace.path(),
        json!({ "logMatches": ["never printed"], "timeout": 300 }),
        SERVING,
    );
    // Streamed, so its command header is written
    let id = "serve-streamed-here".to_string();
    host.run_commands_options = HashMap::from([(
        id.clone(),
        format!(r#"{{ "overrides": {{ "__overrides_unparsed__": [] }}, "options": {SERVING} }}"#),
    )]);
    let inputs = host.ready_when_inputs.remove("serve").unwrap();
    host.ready_when_inputs.insert(id.clone(), inputs);
    host.probed_producers = HashMap::from([("slowest".to_string(), vec![id])]);
    let (host, o) = orchestrator(
        host,
        Arc::default(),
        false,
        false,
        &[
            ("serve-streamed-here", NONE),
            ("slowest", &["~serve-streamed-here"]),
        ],
        1,
        false,
    );
    block_on(async {
        o.init().await.unwrap();
        tokio::time::timeout(Duration::from_secs(10), o.run_loops(1, 1))
            .await
            .unwrap_or_else(|_| panic!("{:#?}", host.log.borrow()))
            .unwrap();
        o.request_stop();
        o.cleanup().await.unwrap();
    });
    let calls = host.calls.borrow();
    let at = |found: &dyn Fn(&(String, Value)) -> bool| {
        calls
            .iter()
            .position(found)
            .unwrap_or_else(|| panic!("{calls:#?}"))
    };
    let header = at(&|(kind, payload)| {
        kind == "writeTaskOutput" && payload["chunk"].as_str().unwrap().contains("echo serving")
    });
    let is_hold = |(kind, payload): &(String, Value)| {
        kind == "log" && payload["message"] == "Waiting for \"serve-streamed-here\" to be ready..."
    };
    assert!(header < at(&is_hold), "{calls:#?}");
    // Logged once, however often dispatch holds it
    assert_eq!(calls.iter().filter(|c| is_hold(c)).count(), 1, "{calls:#?}");
}

/// An orchestrator for `serve` alone, with `configure` applied
fn configured(configure: fn(&mut OrchestratorConfig)) -> (Rc<FakeHost>, Rc<Orchestrator>) {
    let (host, mut o) = orchestrator(
        FakeHost::default(),
        Arc::default(),
        false,
        false,
        &[("serve", NONE)],
        1,
        false,
    );
    configure(&mut Rc::get_mut(&mut o).unwrap().config);
    (host, o)
}

#[test]
fn a_hold_is_logged_once_and_only_where_task_output_prints() {
    let logged = |configure| {
        let (host, o) = configured(configure);
        block_on(async {
            o.log_readiness_holds(&["serve".into()]).await.unwrap();
            o.log_readiness_holds(&["serve".into()]).await.unwrap();
        });
        calls_of(&host, "log")
    };
    assert_eq!(
        logged(|_| {}),
        [json!({ "message": "Waiting for \"serve\" to be ready...", "error": false })]
    );
    // The `summary` style
    assert_eq!(
        logged(|c| c.prints_task_output = false),
        Vec::<Value>::new()
    );
    assert_eq!(logged(|c| c.tui_enabled = true), Vec::<Value>::new());
}

#[test]
fn a_readiness_message_stays_off_stderr_under_the_tui() {
    let (host, o) = configured(|c| c.tui_enabled = true);
    block_on(o.print_readiness_message("serve", "Not ready.")).unwrap();
    assert_eq!(calls_of(&host, "log"), Vec::<Value>::new());
}

/// `serve` alone in the graph, so it is the last task and gets a pty
fn run_server_on_pty(host: FakeHost) -> Rc<FakeHost> {
    let _real_pty = crate::native::pseudo_terminal::pseudo_terminal::lock_real_pty();
    let (host, mut o) = orchestrator(
        host,
        Arc::default(),
        false,
        false,
        &[("serve", NONE)],
        1,
        false,
    );
    Rc::get_mut(&mut o).unwrap().config.pty_supported = true;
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
    let (host, mut o) = orchestrator(
        host,
        Arc::default(),
        false,
        false,
        &[("serve", NONE)],
        1,
        false,
    );
    let config = &mut Rc::get_mut(&mut o).unwrap().config;
    config.initiating_task_ids.insert("serve".into());
    config.pty_supported = pty;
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
        o.process_tasks(&[serve]);
        o.start_continuous_task(serve, 0, true).await.unwrap();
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
        .map(|c| {
            assert_eq!(c["taskId"], "serve");
            (
                c["output"].as_str().unwrap().to_string(),
                c["isCommandHeader"] == true,
            )
        })
        .collect()
}

#[test]
fn a_handle_reads_a_server_s_output_from_its_start_until_it_exits() {
    let workspace = tempfile::tempdir().unwrap();
    let mut host = planned_server(
        workspace.path(),
        json!({ "logMatches": ["last"] }),
        r#"{ "command": "echo first; sleep 0.05; echo last" }"#,
    );
    // So the exit would overtake output still on its way
    host.slow_calls = vec![("continuousOutput", Duration::from_millis(200))];
    let host = run_handled_server(host, async |_, _, _| {});
    assert_eq!(
        output_chunks(&host),
        [
            ("first\n".to_string(), false),
            ("last\n".to_string(), false)
        ]
    );
    let log = host.log.borrow();
    let last_output = log
        .iter()
        .rposition(|l| l == "continuousOutput serve")
        .unwrap();
    assert!(
        last_output < position(&log, "continuousTaskOutput serve"),
        "{log:#?}"
    );
}

#[test]
fn a_handle_reads_a_server_s_output_only_while_js_wants_it() {
    let workspace = tempfile::tempdir().unwrap();
    let host = planned_server(
        workspace.path(),
        json!({ "logMatches": ["early"] }),
        r#"{ "command": "sleep 0.2; echo early; sleep 0.3; echo later" }"#,
    );
    let host = run_handled_server(host, async |host, o, serve| {
        // As JS does when nothing subscribed in the turn it got the handle
        o.want_continuous_output(serve, false);
        logged(host, "publishReadiness serve").await;
        o.want_continuous_output(serve, true);
    });
    assert_eq!(output_chunks(&host), [("later\n".to_string(), false)]);
}

#[test]
fn a_handle_reads_the_headers_a_pty_prints_as_headers() {
    let workspace = tempfile::tempdir().unwrap();
    let host = planned_server(
        workspace.path(),
        json!({ "logMatches": ["two"] }),
        r#"{ "commands": ["sleep 0.3", "echo two"], "parallel": false }"#,
    );
    // A handle's start is the last task only under the TUI, as in JS
    let host = run_initiating_server(host, true, async |host, o| {
        logged(host, "setTaskReadiness serve").await;
        o.watch_continuous_output(o.task_idx("serve").unwrap());
    });
    let chunks = output_chunks(&host);
    let header = chunks
        .iter()
        .position(|(c, header)| *header && c.contains("echo two"));
    let output = chunks
        .iter()
        .position(|(c, header)| !*header && c.contains("two"));
    assert!(header.is_some() && header < output, "{chunks:#?}");
}

#[test]
fn a_caller_of_start_continuous_task_gets_a_server_run_here() {
    let workspace = tempfile::tempdir().unwrap();
    let (host, o) = orchestrator(
        planned_server(
            workspace.path(),
            json!({ "logMatches": ["serving"] }),
            SERVING,
        ),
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
        o.process_tasks(&[serve]);
        o.start_continuous_task(serve, 0, true).await.unwrap();
        o.kill_continuous_task(serve, None).await;
        o.continuous_task_exit_handled(serve).await;
    });
    let [exit] = calls_of(&host, "continuousTaskOutput").try_into().unwrap();
    assert_eq!(exit["code"], 143);
}

#[test]
fn a_handle_kills_its_server_with_the_signal_it_gives() {
    let workspace = tempfile::tempdir().unwrap();
    let mut host = planned_server(
        workspace.path(),
        json!({ "logMatches": ["serving"] }),
        SERVING,
    );
    // So its exit is handled well after its process ends
    host.slow_calls = vec![("continuousTaskOutput", Duration::from_millis(300))];
    let host = run_initiating_server(host, false, async |host, o| {
        logged(host, "publishReadiness serve").await;
        let serve = o.task_idx("serve").unwrap();
        o.kill_continuous_task(serve, Some(&Either::A("SIGINT".into())))
            .await;
        o.continuous_task_exit_handled(serve).await;
        position(&host.log.borrow(), "endTasks serve");
    });
    let [exit] = calls_of(&host, "continuousTaskOutput").try_into().unwrap();
    assert_eq!(exit["code"], 130);
}

#[test]
fn a_kill_between_commands_ends_with_the_code_of_its_signal() {
    let workspace = tempfile::tempdir().unwrap();
    let host = planned_server(
        workspace.path(),
        json!({ "logMatches": ["first"] }),
        // Its output stays open after its process is reaped
        r#"{ "commands": ["(sleep 1 &); echo first", "sleep 30"], "parallel": false }"#,
    );
    let host = run_handled_server(host, async |host, o, serve| {
        logged(host, "publishReadiness serve").await;
        tokio::time::sleep(Duration::from_millis(200)).await;
        o.kill_continuous_task(serve, Some(&Either::A("SIGINT".into())))
            .await;
    });
    let [exit] = calls_of(&host, "continuousTaskOutput").try_into().unwrap();
    assert_eq!(exit["code"], 130);
}

#[test]
fn a_handle_keeps_what_a_run_commands_ready_when_leaves_running() {
    let workspace = tempfile::tempdir().unwrap();
    let pid_file = workspace.path().join("pid");
    let options = format!(
        r#"{{ "command": "echo $$ > {}; echo serving; sleep 0.2; echo later; exec sleep 30", "readyWhen": "serving" }}"#,
        pid_file.display()
    );
    let host = planned_server(
        workspace.path(),
        json!({ "logMatches": ["serving"] }),
        &options,
    );
    run_handled_server(host, async move |host, o, serve| {
        logged(host, "continuousTaskOutput serve").await;
        // Its run ended at the match
        assert_eq!(calls_of(host, "continuousTaskOutput")[0]["code"], 0);
        // Its handle still hears it
        let later = || output_chunks(host).iter().any(|(c, _)| c.contains("later"));
        for _ in 0..50 {
            if later() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(later(), "{:#?}", host.log.borrow());
        // Nothing disposes under it
        let exit = o.continuous_task_exit_handled(serve);
        let waited = tokio::time::timeout(Duration::from_millis(100), exit).await;
        assert!(
            waited.is_err(),
            "its exit was handled with its command running"
        );
        // As `RunningNodeProcess.kill` waits for the exit
        o.kill_continuous_task(serve, Some(&Either::A("SIGINT".into())))
            .await;
        let pid = std::fs::read_to_string(&pid_file).unwrap();
        let pid = nix::unistd::Pid::from_raw(pid.trim().parse().unwrap());
        assert!(
            nix::sys::signal::kill(pid, None).is_err(),
            "it runs after its handle's kill"
        );
    });
}

#[test]
fn a_handle_hears_what_a_ready_when_leaves_until_its_pipes_close() {
    let workspace = tempfile::tempdir().unwrap();
    // The command has exited by the match; its child still prints
    let options = r#"{ "command": "(sleep 0.2; echo serving; sleep 0.3; echo later) & exit 0", "readyWhen": "serving" }"#;
    let host = planned_server(
        workspace.path(),
        json!({ "logMatches": ["serving"] }),
        options,
    );
    let host = run_handled_server(host, async |host, o, serve| {
        // Nothing subscribed as the handle was returned
        o.want_continuous_output(serve, false);
        logged(host, "continuousTaskOutput serve").await;
        // Something subscribes after the exit
        o.want_continuous_output(serve, true);
        let exit = o.continuous_task_exit_handled(serve);
        tokio::time::timeout(Duration::from_secs(5), exit)
            .await
            .expect("its commands never ended");
        assert!(!o.st.borrow().spawned.contains_key(&serve));
    });
    let [exit] = calls_of(&host, "continuousTaskOutput").try_into().unwrap();
    assert_eq!(exit["code"], 0);
    let chunks = output_chunks(&host);
    assert!(
        !chunks.iter().any(|(c, _)| c.contains("serving")),
        "{chunks:?}"
    );
    assert!(
        chunks.iter().any(|(c, _)| c.contains("later")),
        "{chunks:?}"
    );
}

#[test]
fn a_handle_hears_what_a_ready_when_matched_before_its_exit_and_the_rest_after() {
    let workspace = tempfile::tempdir().unwrap();
    let options = r#"{ "command": "echo a; sleep 0.05; echo b; sleep 0.05; echo serving; sleep 0.3; echo later", "readyWhen": "serving" }"#;
    let host = FakeHost {
        chunk_delay: Duration::from_millis(100),
        ..planned_server(
            workspace.path(),
            json!({ "logMatches": ["serving"] }),
            options,
        )
    };
    let host = run_handled_server(host, async |_, _, _| {});
    let calls = host.calls.borrow();
    let exit = calls
        .iter()
        .position(|(kind, _)| kind == "continuousTaskOutput")
        .unwrap();
    let chunk = |text: &str| {
        calls.iter().position(|(kind, payload)| {
            kind == "continuousOutput" && payload["output"].as_str().unwrap().contains(text)
        })
    };
    assert!(chunk("serving").unwrap() < exit, "{calls:#?}");
    assert!(chunk("later").unwrap() > exit, "{calls:#?}");
}

#[test]
fn servers_with_no_commands_or_a_plan_that_throws_stay_here() {
    let workspace = tempfile::tempdir().unwrap();
    let options = r#"{ "commands": [] }"#;
    let host = planned_server(workspace.path(), json!({ "logMatches": ["a"] }), options);
    let host = run_handled_server(host, async |_, _, _| {});
    let [exit] = calls_of(&host, "continuousTaskOutput").try_into().unwrap();
    assert_eq!(exit["code"], 0);

    let options = r#"{ "commands": ["echo a"], "parallel": false, "readyWhen": "a" }"#;
    let host = planned_server(workspace.path(), json!({ "logMatches": ["a"] }), options);
    let host = run_handled_server(host, async |_, _, _| {});
    let [exit] = calls_of(&host, "continuousTaskOutput").try_into().unwrap();
    assert_eq!(exit["code"], 1);
    assert!(output_chunks(&host).is_empty());
}

#[test]
fn a_handle_s_kill_waits_for_what_a_ready_when_leaves_to_close() {
    let workspace = tempfile::tempdir().unwrap();
    let closed = workspace.path().join("closed");
    // An orphan the kill does not reach holds the pipes until `closed` exists
    let options = format!(
        r#"{{ "command": "echo serving; ( (i=0; while [ ! -e {} ] && [ $i -lt 100 ]; do sleep 0.05; i=$((i+1)); done; echo bye) & ); exec sleep 30", "readyWhen": "serving" }}"#,
        closed.display()
    );
    let host = planned_server(
        workspace.path(),
        json!({ "logMatches": ["serving"] }),
        &options,
    );
    let host = run_handled_server(host, async move |host, o, serve| {
        logged(host, "continuousTaskOutput serve").await;
        let close = tokio::task::spawn_local(async move {
            tokio::time::sleep(Duration::from_millis(300)).await;
            std::fs::write(&closed, "").unwrap();
        });
        let start = std::time::Instant::now();
        o.kill_continuous_task(serve, None).await;
        assert!(start.elapsed() >= Duration::from_millis(250));
        close.await.unwrap();
    });
    assert!(output_chunks(&host).iter().any(|(c, _)| c.contains("bye")));
}

#[test]
fn a_command_whose_watcher_fails_is_not_killed_by_its_pid_later() {
    let workspace = tempfile::tempdir().unwrap();
    let pid_file = workspace.path().join("pid");
    let options = format!(
        r#"{{ "command": "echo $$ > {}; exec sleep 30" }}"#,
        pid_file.display()
    );
    let mut host = planned_server(
        workspace.path(),
        json!({ "logMatches": ["never"] }),
        &options,
    );
    // Its watcher returns once it has the pid, and the command runs on
    let id = "serve-unchecked-here";
    let options = host.run_commands_options.remove("serve").unwrap();
    host.run_commands_options.insert(id.to_string(), options);
    let inputs = host.ready_when_inputs.remove("serve").unwrap();
    host.ready_when_inputs.insert(id.to_string(), inputs);
    host.failing_calls = vec!["taskProcessStarted"];
    let (host, o) = orchestrator(host, Arc::default(), false, false, &[(id, NONE)], 1, false);
    block_on(async {
        o.init().await.unwrap();
        let serve = o.task_idx(id).unwrap();
        o.process_tasks(&[serve]);
        o.start_continuous_task(serve, 0, true).await.unwrap();
        let exit = o.continuous_task_exit_handled(serve);
        tokio::time::timeout(Duration::from_secs(5), exit)
            .await
            .unwrap_or_else(|_| panic!("{:#?}", host.log.borrow()));
        assert!(!o.st.borrow().spawned.contains_key(&serve));
        while !pid_file.exists() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let pid = std::fs::read_to_string(&pid_file).unwrap();
        let pid = nix::unistd::Pid::from_raw(pid.trim().parse().unwrap());
        let _ = nix::sys::signal::kill(pid, nix::sys::signal::Signal::SIGKILL);
        // Its exit, which nothing watches, forgets the pid
        until(|| o.live_pids().lock().unwrap().is_empty()).await;
    });
}

#[test]
fn a_server_s_check_reads_its_env_file_only_as_js_builds_it() {
    let workspace = tempfile::tempdir().unwrap();
    let missing = workspace.path().join("missing.env");
    let options = format!(
        r#"{{ "command": "echo serving; sleep 30", "envFile": "{}" }}"#,
        missing.display()
    );
    let enoent = format!(
        "ENOENT: no such file or directory, open '{}'",
        missing.display()
    );
    // A check that reads no env leaves the error to the run
    let host = planned_server(
        workspace.path(),
        json!({ "logMatches": ["serving"] }),
        &options,
    );
    let host = run_handled_server(host, async |_, _, _| {});
    let [exit] = calls_of(&host, "continuousTaskOutput").try_into().unwrap();
    assert_eq!(exit["code"], 1);
    assert!(exit["terminalOutput"].as_str().unwrap().contains(&enoent));
    // One that reads it fails the server before it starts, as `env()` throws
    let (host, o) = orchestrator(
        planned_server(
            workspace.path(),
            json!({ "url": "http://localhost:{env.PORT}" }),
            &options,
        ),
        Arc::default(),
        false,
        false,
        &[("serve", NONE)],
        1,
        false,
    );
    let start = block_on(async {
        o.init().await.unwrap();
        let serve = o.task_idx("serve").unwrap();
        o.process_tasks(&[serve]);
        o.start_continuous_task(serve, 0, true).await.unwrap()
    });
    assert!(
        matches!(&start, super::StartOutcome::Noop(output) if output.contains(&enoent)),
        "{:#?}",
        host.log.borrow()
    );
}

#[test]
fn a_log_check_here_reads_a_pty_as_its_output_comes() {
    let workspace = tempfile::tempdir().unwrap();
    let host = run_server_on_pty(planned_server(
        workspace.path(),
        json!({ "logMatches": ["serving"] }),
        SERVING,
    ));
    assert_eq!(
        calls_of(&host, "setTaskReadiness").last(),
        Some(&json!({ "taskId": "serve", "status": 1 }))
    );
}

#[test]
fn a_log_check_here_skips_the_header_a_pty_prints() {
    let workspace = tempfile::tempdir().unwrap();
    let host = run_server_on_pty(planned_server(
        workspace.path(),
        json!({ "logMatches": ["serving"], "timeout": 300 }),
        r#"{ "command": "echo started; sleep 30 # serving" }"#,
    ));
    assert_eq!(
        calls_of(&host, "setTaskReadiness").last(),
        Some(&json!({ "taskId": "serve", "status": 2 }))
    );
}

#[test]
fn a_log_check_here_reads_the_output_as_prefixed() {
    let workspace = tempfile::tempdir().unwrap();
    let host = planned_server(
        workspace.path(),
        json!({ "logMatches": ["web serving"] }),
        r#"{ "commands": [{ "command": "echo serving; sleep 30", "prefix": "web" }], "parallel": true }"#,
    );
    let host = run_server(host, async |host, _| {
        logged(host, "publishReadiness serve").await
    });
    assert_eq!(
        calls_of(&host, "setTaskReadiness").last(),
        Some(&json!({ "taskId": "serve", "status": 1 }))
    );
}

#[test]
fn a_log_check_here_reads_stderr() {
    let workspace = tempfile::tempdir().unwrap();
    let host = planned_server(
        workspace.path(),
        json!({ "logMatches": ["serving"] }),
        r#"{ "command": "echo serving >&2; sleep 30" }"#,
    );
    let host = run_server(host, async |host, _| {
        logged(host, "publishReadiness serve").await
    });
    assert_eq!(
        calls_of(&host, "setTaskReadiness").last(),
        Some(&json!({ "taskId": "serve", "status": 1 }))
    );
}

#[test]
fn a_log_check_here_reads_the_warning_that_commands_exited_before_ready() {
    let workspace = tempfile::tempdir().unwrap();
    // As JS feeds the warning to its output callbacks
    let host = planned_server(
        workspace.path(),
        json!({ "logMatches": ["exited before printing"] }),
        r#"{ "commands": ["echo a", "echo b"], "parallel": true, "readyWhen": ["never"] }"#,
    );
    let host = run_server(host, async |host, _| {
        logged(host, "publishReadiness serve").await
    });
    assert!(
        calls_of(&host, "setTaskReadiness").contains(&json!({ "taskId": "serve", "status": 1 })),
        "{:#?}",
        host.log.borrow()
    );
}

#[test]
fn a_check_here_starts_its_clock_once_its_process_starts() {
    let workspace = tempfile::tempdir().unwrap();
    let mut host = planned_server(
        workspace.path(),
        json!({ "logMatches": ["never printed"], "timeout": 1 }),
        SERVING,
    );
    let id = "serve-streamed-here".to_string();
    host.run_commands_options = HashMap::from([(
        id.clone(),
        format!(r#"{{ "overrides": {{ "__overrides_unparsed__": [] }}, "options": {SERVING} }}"#),
    )]);
    let inputs = host.ready_when_inputs.remove("serve").unwrap();
    host.ready_when_inputs.insert(id.clone(), inputs);
    host.waited_producers = HashSet::from([id.clone()]);
    let (host, o) = orchestrator(
        host,
        Arc::default(),
        false,
        false,
        &[
            ("serve-streamed-here", NONE),
            ("slowest", &["~serve-streamed-here"]),
        ],
        1,
        false,
    );
    block_on(async {
        o.init().await.unwrap();
        tokio::time::timeout(Duration::from_secs(10), o.run_loops(1, 1))
            .await
            .unwrap_or_else(|_| panic!("{:#?}", host.log.borrow()))
            .unwrap();
        o.request_stop();
        o.cleanup().await.unwrap();
    });
    let [failure] = errors_logged(&host)
        .try_into()
        .unwrap_or_else(|_| panic!("{:#?}", host.log.borrow()));
    assert_eq!(
        failure,
        ready_when::timeout_message(&id, 1, "logMatches \"never printed\"")
    );
    // After the logged command and its header
    let log = host.log.borrow();
    let writes: Vec<usize> = (0..log.len())
        .filter(|&i| log[i].starts_with("writeTaskOutput"))
        .collect();
    let pending = position(&log, &format!("setTaskReadiness {id}"));
    assert!(pending > writes[1], "{log:#?}");
}

#[test]
fn a_server_whose_run_panics_before_it_starts_stops_the_run() {
    let workspace = tempfile::tempdir().unwrap();
    let mut host = planned_server(workspace.path(), json!({ "port": 4999 }), SERVING);
    // Streamed, so its run writes its header before it spawns
    let id = "serve-streamed-here".to_string();
    host.run_commands_options = HashMap::from([(
        id.clone(),
        format!(r#"{{ "overrides": {{ "__overrides_unparsed__": [] }}, "options": {SERVING} }}"#),
    )]);
    let inputs = host.ready_when_inputs.remove("serve").unwrap();
    host.ready_when_inputs.insert(id.clone(), inputs);
    host.panicking_chunk = Some("echo serving");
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
        let _ = tokio::time::timeout(Duration::from_secs(5), o.run_loops(1, 1))
            .await
            .unwrap_or_else(|_| panic!("{:#?}", host.log.borrow()));
    });
    assert_eq!(o.st.borrow().panic.as_deref(), Some("wrote echo serving"));
}

#[test]
fn a_stop_before_a_server_s_probe_spawns_never_marks_it_pending() {
    stop_a_server_around_its_probe(false);
}

#[test]
fn a_stop_while_a_server_s_probe_runs_never_marks_it_pending() {
    stop_a_server_around_its_probe(true);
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
                *spawned.borrow_mut() = Some(stopping.spawn(async move {
                    this.request_stop();
                    this.cleanup().await.unwrap();
                }));
            } else {
                stopping.request_stop();
            }
        }));
        let this = Rc::clone(&o);
        // As napi's `run` cleans up on a stop while the loops still run
        let loops = o.spawn(async move { this.run_loops(1, 1).await });
        logged(&host, "writeTaskOutput ").await;
        let spawned = cleanup.borrow_mut().take();
        match spawned {
            Some(cleanup) => cleanup.await.unwrap().unwrap(),
            None => o.cleanup().await.unwrap(),
        }
        let _ = loops.await;
    });
    let log = host.log.borrow();
    assert!(!log.contains(&format!("setTaskReadiness {id}")), "{log:#?}");
}

#[test]
fn a_log_check_here_times_out_on_a_match_only_in_the_command_header() {
    let workspace = tempfile::tempdir().unwrap();
    let host = FakeHost {
        waited_producers: HashSet::from(["serve".to_string()]),
        ..planned_server(
            workspace.path(),
            json!({ "logMatches": ["serving"], "timeout": 300 }),
            r#"{ "command": "echo started; sleep 30 # serving" }"#,
        )
    };
    let host = run_server(host, async |host, _| {
        logged(host, "publishReadiness serve").await
    });
    let failure = ready_when::timeout_message("serve", 300, "logMatches \"serving\"");
    assert_eq!(errors_logged(&host), [failure.as_str()]);
    // Kept with its output
    let [exit] = calls_of(&host, "continuousTaskOutput").try_into().unwrap();
    assert_eq!(exit["readinessFailure"], failure);
}

/// Rows in which another process runs `serve`, which is ready
struct ServeElsewhere;

impl TaskRows for ServeElsewhere {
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
        Ok(Some(TaskReadiness::Ready))
    }
    fn publish(&self, _: &str, _: TaskReadiness, _: Option<&str>) -> anyhow::Result<()> {
        Ok(())
    }
    fn ready_url(&self, _: &str) -> anyhow::Result<Option<String>> {
        Ok(None)
    }
}

#[test]
fn rust_reads_the_ready_when_of_a_server_another_process_runs() {
    let workspace = tempfile::tempdir().unwrap();
    let host = FakeHost {
        rows: RefCell::new(Some(Box::new(ServeElsewhere))),
        ..planned_server(workspace.path(), json!({ "port": 4999 }), SERVING)
    };
    run_server(host, async |host, _| {
        logged_message(host, WAITING_ELSEWHERE).await
    });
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

impl TaskRows for ServeElsewhereWhile {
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
        rows: RefCell::new(Some(Box::new(ServeElsewhereWhile(
            Rc::clone(running),
            Rc::default(),
        )))),
        ..planned_server(workspace, json!({ "port": 4999 }), SERVING)
    }
}

#[test]
fn a_server_another_process_runs_exits_once_its_row_is_gone() {
    let workspace = tempfile::tempdir().unwrap();
    let running = Rc::new(Cell::new(true));
    let (host, mut o) = orchestrator(
        served_elsewhere(workspace.path(), &running),
        Arc::default(),
        false,
        false,
        &[("serve", NONE)],
        1,
        false,
    );
    // So the run ends only with its exit
    Rc::get_mut(&mut o)
        .unwrap()
        .config
        .initiating_task_ids
        .insert("serve".into());
    block_on(async {
        o.init().await.unwrap();
        let gone = async {
            logged_message(&host, WAITING_ELSEWHERE).await;
            // Past a few polls that find its row
            tokio::time::sleep(Duration::from_millis(350)).await;
            assert!(!host.log.borrow().contains(&"endTasks serve".to_string()));
            running.set(false);
        };
        let run = tokio::time::timeout(Duration::from_secs(5), o.run_loops(1, 1));
        let (ran, ()) = tokio::join!(run, gone);
        ran.expect("the run never saw serve exit").unwrap();
    });
    position(&host.log.borrow(), "endTasks serve");
}

/// Rows in which another process runs `serve` while the next read says so;
/// a read past the queue fails
struct ServeElsewhereReads(Rc<RefCell<std::collections::VecDeque<bool>>>);

impl TaskRows for ServeElsewhereReads {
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

#[test]
fn a_watch_that_cannot_read_the_rows_warns_once_and_keeps_polling() {
    let workspace = tempfile::tempdir().unwrap();
    // Running at start, then failed reads until the row is gone
    let reads = Rc::new(RefCell::new([true].into_iter().collect()));
    let (host, mut o) = orchestrator(
        FakeHost {
            rows: RefCell::new(Some(Box::new(ServeElsewhereReads(Rc::clone(&reads))))),
            ..planned_server(workspace.path(), json!({ "port": 4999 }), SERVING)
        },
        Arc::default(),
        false,
        false,
        &[("serve", NONE)],
        1,
        false,
    );
    Rc::get_mut(&mut o)
        .unwrap()
        .config
        .initiating_task_ids
        .insert("serve".into());
    block_on(async {
        o.init().await.unwrap();
        let run = tokio::time::timeout(Duration::from_secs(5), o.run_loops(1, 1));
        let recovered = async {
            logged_message(&host, "Failed to watch serve: database is locked").await;
            tokio::time::sleep(Duration::from_millis(250)).await;
            reads.borrow_mut().push_back(false);
        };
        let (ran, ()) = tokio::join!(run, recovered);
        ran.expect("the watch stopped at the error").unwrap();
    });
    let warnings = calls_of(&host, "log")
        .into_iter()
        .filter(|c| {
            c["message"]
                .as_str()
                .is_some_and(|m| m.starts_with("Failed to watch"))
        })
        .count();
    assert_eq!(warnings, 1);
}

#[test]
fn cleanup_detaches_from_a_server_another_process_runs() {
    let workspace = tempfile::tempdir().unwrap();
    let polls = Rc::new(Cell::new(0));
    let host = FakeHost {
        rows: RefCell::new(Some(Box::new(ServeElsewhereWhile(
            Rc::new(Cell::new(true)),
            Rc::clone(&polls),
        )))),
        ..planned_server(workspace.path(), json!({ "port": 4999 }), SERVING)
    };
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
        logged_message(&host, WAITING_ELSEWHERE).await;
        o.request_stop();
        o.cleanup().await.unwrap();
        // Its rows are no longer read
        let read = polls.get();
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert_eq!(polls.get(), read);
    });
}

#[test]
fn a_handle_to_a_server_elsewhere_is_watched_here_until_it_detaches() {
    let workspace = tempfile::tempdir().unwrap();
    let polls = Rc::new(Cell::new(0));
    let host = FakeHost {
        rows: RefCell::new(Some(Box::new(ServeElsewhereWhile(
            Rc::new(Cell::new(true)),
            Rc::clone(&polls),
        )))),
        ..planned_server(workspace.path(), json!({ "port": 4999 }), SERVING)
    };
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
        let start = o.start_continuous_task(serve, 0, true).await.unwrap();
        assert!(matches!(start, super::StartOutcome::Shared));
        logged_message(&host, WAITING_ELSEWHERE).await;
        o.kill_continuous_task(serve, None).await;
        let exit = o.continuous_task_exit_handled(serve);
        tokio::time::timeout(Duration::from_secs(5), exit)
            .await
            .expect("its detach was never handled");
        // Its rows are no longer read
        let read = polls.get();
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert_eq!(polls.get(), read);
    });
}

#[test]
fn a_server_holds_its_row_until_it_stops() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("rows.db");
    let open = || {
        RunningTasksService::new(&External::new(Arc::new(Mutex::new(
            initialize_db(&path).unwrap(),
        ))))
        .unwrap()
    };
    let mut elsewhere = open();
    let id = "serve-ready-on-start".to_string();
    let host = FakeHost {
        rows: RefCell::new(Some(Box::new(RefCell::new(open())))),
        ..Default::default()
    };
    let (_host, o) = orchestrator(
        host,
        Arc::default(),
        false,
        false,
        &[(&id, NONE), ("app", &["~serve-ready-on-start"])],
        1,
        false,
    );
    block_on(async {
        o.init().await.unwrap();
        o.run_loops(1, 1).await.unwrap();
        assert_eq!(
            elsewhere.get_running_tasks(vec![id.clone()]).unwrap(),
            std::slice::from_ref(&id)
        );
        assert_eq!(
            elsewhere.get_task_readiness(id.clone()).unwrap(),
            Some(TaskReadiness::Ready)
        );
        o.request_stop();
        o.cleanup().await.unwrap();
        let runs: Vec<_> = o.st.borrow().continuous_runs.values().cloned().collect();
        futures::future::join_all(runs).await;
    });
    assert_eq!(
        elsewhere.get_running_tasks(vec![id.clone()]).unwrap(),
        Vec::<String>::new()
    );
    assert_eq!(elsewhere.get_task_readiness(id).unwrap(), None);
}

#[test]
fn a_stop_kills_a_planned_server_still_starting() {
    let host = FakeHost {
        slow_calls: vec![("setTaskReadiness", Duration::from_millis(300))],
        ..Default::default()
    };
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
    block_on(async {
        o.init().await.unwrap();
        // Its plan has come, and its entry waits on this call
        let stop = async {
            while !host
                .log
                .borrow()
                .iter()
                .any(|l| l == "setTaskReadiness serve-ready-on-start")
            {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            o.request_stop();
            o.cleanup().await.unwrap();
        };
        let (ran, ()) = futures::join!(
            tokio::time::timeout(Duration::from_secs(10), o.run_loops(1, 1)),
            stop
        );
        ran.expect("the run finishes").unwrap();
        let runs: Vec<_> = o.st.borrow().continuous_runs.values().cloned().collect();
        tokio::time::timeout(Duration::from_secs(3), futures::future::join_all(runs))
            .await
            .expect("its run ends");
    });
    let [output] = calls_of(&host, "continuousTaskOutput").try_into().unwrap();
    assert_eq!(output["code"], 143);
}

#[test]
fn a_server_planned_while_the_run_stops_never_starts() {
    let host = FakeHost {
        slow_calls: vec![("startTasks", Duration::from_millis(300))],
        ..Default::default()
    };
    let (host, o) = orchestrator(
        host,
        Arc::default(),
        false,
        false,
        &[("serve-streamed", NONE), ("app", &["~serve-streamed"])],
        1,
        false,
    );
    let started = std::time::Instant::now();
    block_on(async {
        o.init().await.unwrap();
        let stop = async {
            logged(&host, "startTasks serve-streamed").await;
            o.request_stop();
            o.cleanup().await.unwrap();
        };
        let (ran, ()) = futures::join!(
            tokio::time::timeout(Duration::from_secs(10), o.run_loops(1, 1)),
            stop
        );
        ran.expect("the run finishes").unwrap();
        // What is left of the start runs out
        tokio::time::sleep(Duration::from_millis(500)).await;
    });
    // A server it started would hold the runtime's end for its 30s
    assert!(started.elapsed() < Duration::from_secs(3));
    for output in calls_of(&host, "continuousTaskOutput") {
        assert_eq!(output["terminalOutput"], "", "{output}");
    }
}

#[test]
fn a_continuous_task_that_exits_while_needed_fails() {
    let host = run_on(
        FakeHost::default(),
        Arc::default(),
        false,
        false,
        &[("serve-crash", NONE), ("slow", &["~serve-crash"])],
        1,
        false,
    );
    let [output] = calls_of(&host, "continuousTaskOutput").try_into().unwrap();
    assert_eq!(output["code"], 3);
    let log = host.log.borrow().clone();
    // Its row goes first, so a failed output call cannot strand it
    assert!(
        position(&log, "releaseRow serve-crash")
            < position(&log, "continuousTaskOutput serve-crash"),
        "{log:#?}"
    );
    assert!(
        output["terminalOutput"]
            .as_str()
            .unwrap()
            .starts_with("> echo up; exit 3\r\n\r\nup\n"),
        "{output}"
    );
    let errors = calls_of(&host, "log");
    assert!(
        errors.iter().any(|e| e
            .to_string()
            .contains("is continuous but exited with code 3")),
        "{errors:?}"
    );
}

#[test]
fn nx_stays_when_a_pty_fork_a_signal_ended_runs_in_the_tui() {
    let _real_pty = crate::native::pseudo_terminal::pseudo_terminal::lock_real_pty();
    let tasks = [("fork-pty-interrupted", NONE)];
    let (host, mut o) = orchestrator(
        FakeHost::default(),
        Arc::default(),
        false,
        false,
        &tasks,
        1,
        false,
    );
    Rc::get_mut(&mut o).unwrap().config.tui_enabled = true;
    block_on(async {
        o.init().await.unwrap();
        tokio::time::timeout(Duration::from_secs(10), o.run_loops(1, 0))
            .await
            .expect("the run finishes")
            .unwrap();
    });
    assert!(calls_of(&host, "exitProcess").is_empty());
    assert_eq!(
        post_run_results(&host)["fork-pty-interrupted"].0["code"],
        130
    );
}

#[test]
fn a_pty_fork_that_cannot_start_fails_with_why() {
    let _real_pty = crate::native::pseudo_terminal::pseudo_terminal::lock_real_pty();
    let host = run_on(
        FakeHost::default(),
        Arc::default(),
        false,
        false,
        &[("fork-pty-missing", NONE)],
        1,
        false,
    );
    let results = post_run_results(&host);
    let result = &results["fork-pty-missing"].0;
    assert_eq!(result["code"], 1);
    let output = result["terminalOutput"].as_str().unwrap();
    assert!(output.contains("/nonexistent/node"), "{output:?}");
    assert!(calls_of(&host, "exitProcess").is_empty());
}

#[test]
fn a_fork_that_sends_what_is_not_json_says_so_in_its_output() {
    let host = run_on(
        FakeHost::default(),
        Arc::default(),
        false,
        false,
        &[("fork-garbled", NONE)],
        1,
        false,
    );
    let results = post_run_results(&host);
    let output = results["fork-garbled"].0["terminalOutput"]
        .as_str()
        .unwrap();
    assert!(
        output.starts_with("Error: the executor sent a message that is not JSON"),
        "{output:?}"
    );
    assert!(calls_of(&host, "sendToParent").is_empty());
}

#[test]
fn a_fork_that_cannot_start_fails_its_task() {
    let host = run_on(
        FakeHost::default(),
        Arc::default(),
        false,
        false,
        &[("fork-missing", NONE)],
        1,
        false,
    );
    let results = post_run_results(&host);
    let result = &results["fork-missing"].0;
    assert_eq!(result["code"], 1);
    // The host prints it with the task's other output
    assert!(calls_of(&host, "printTaskTerminalOutput").is_empty());
    let output = result["terminalOutput"].as_str().unwrap();
    assert!(
        output.starts_with("Error: spawn /nonexistent/node"),
        "{output:?}"
    );
}

#[test]
fn a_fork_ends_without_reading_its_message_or_closing_its_channel() {
    let started = std::time::Instant::now();
    let host = run_on(
        FakeHost::default(),
        Arc::default(),
        false,
        false,
        &[("fork-deaf", NONE), ("fork-lingering", NONE)],
        2,
        false,
    );
    let results = post_run_results(&host);
    assert_eq!(results["fork-deaf"].0["status"], "success");
    assert_eq!(results["fork-lingering"].0["status"], "success");
    // The grandchild holds the channel 3s; the drain lets it go after 1s
    assert!(started.elapsed() < Duration::from_millis(2500));
}

#[test]
fn a_streamed_fork_writes_its_non_empty_lines_as_they_come() {
    let host = run_on(
        FakeHost::default(),
        Arc::default(),
        false,
        false,
        &[("fork-streamed", NONE)],
        1,
        false,
    );
    let mut written = calls_of(&host, "writeTaskOutput");
    written.sort_by_key(|w| w["chunk"].as_str().unwrap().to_string());
    assert_eq!(
        written,
        [
            json!({ "chunk": "\n> nx run fork-streamed:t\n\n", "stderr": false }),
            json!({ "chunk": "err\n", "stderr": true }),
            json!({ "chunk": "out\n", "stderr": false }),
        ]
    );
    let results = post_run_results(&host);
    let output = results["fork-streamed"].0["terminalOutput"]
        .as_str()
        .unwrap();
    assert!(output.contains("out\r\n\n"), "{output:?}");
}

#[test]
fn a_prefixed_fork_writes_its_lines_prefixed_by_its_project() {
    let (host, _) = run_one("fork-prefixed");
    let mut written = calls_of(&host, "writeTaskOutput");
    written.sort_by_key(|w| w["chunk"].as_str().unwrap().to_string());
    assert_eq!(
        written,
        [
            json!({ "chunk": "\n> nx run fork-prefixed:t\n\n", "stderr": false }),
            json!({ "chunk": "fork-prefixed: err\n", "stderr": true }),
            json!({ "chunk": "fork-prefixed: out\n", "stderr": false }),
        ]
    );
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

#[test]
fn parallel_commands_join_their_output_in_the_order_they_finish() {
    let (_, result) = run_one("par-ok");
    assert_eq!(result["status"], "success");
    assert_eq!(
        output_of(&result),
        "> echo two\r\n\r\ntwo\n\r\n> sleep 0.3; echo one\r\n\r\none\n"
    );
}

#[test]
fn ready_when_text_read_after_a_failed_exit_completes_the_task() {
    let (_, result) = run_one("par-ready-after-exit");
    assert_eq!(result["code"], 0, "{result}");
}

#[test]
fn a_failed_command_read_after_a_sibling_is_ready_ends_the_task_as_it_ends() {
    // Its own readyWhen text still completes the task
    for (id, code) in [
        ("par-tail-after-sibling-ready", 1),
        ("par-ready-after-sibling-ready", 0),
    ] {
        let (_, result) = run_one(id);
        assert_eq!(result["code"], code, "{id}: {result}");
    }
}

#[test]
fn the_first_parallel_command_to_fail_stops_the_rest() {
    let started = std::time::Instant::now();
    let (_, result) = run_one("par-fail");
    assert_eq!(result["status"], "failure");
    assert_eq!(result["code"], 1);
    let output = output_of(&result);
    assert!(
        output.starts_with("> echo bad; exit 2\r\n\r\nbad\n\r\n"),
        "{output:?}"
    );
    assert!(
        output.ends_with(r#"Warning: command "echo bad; exit 2" exited with non-zero status code"#),
        "{output:?}"
    );
    assert!(started.elapsed() < Duration::from_secs(3));
}

#[test]
fn ready_when_ends_the_task_once_its_text_is_printed() {
    let (_, result) = run_one("par-ready");
    assert_eq!(result["status"], "success");
    // Without what the command prints later, as it keeps running
    assert_eq!(
        output_of(&result),
        "> echo starting; sleep 0.3; echo up; sleep 1; echo late\r\n\r\nstarting\nup\n"
    );
}

#[test]
fn ready_when_counts_strings_any_command_prints() {
    let (_, result) = run_one("par-ready-split");
    assert_eq!(result["status"], "success");
    // The command that printed the last string ends the task, with its output
    assert_eq!(
        output_of(&result),
        "> sleep 0.3; echo web-up; sleep 1; echo late\r\n\r\nweb-up\n"
    );
}

#[test]
fn commands_that_exit_before_ready_when_fail_the_task_with_the_strings_missing() {
    let (_, result) = run_one("par-early");
    assert_eq!(result["status"], "failure");
    assert_eq!(
        output_of(&result),
        concat!(
            "> echo a\r\n\r\na\n",
            r#"Warning: command "echo a" exited before printing the readyWhen text "never""#
        )
    );
}

#[test]
fn a_parallel_command_prefixes_its_lines_that_are_not_blank() {
    let (_, result) = run_one("par-styled");
    assert_eq!(result["status"], "success");
    assert!(
        output_of(&result).contains("api a\n\napi b\n"),
        "{:?}",
        output_of(&result)
    );
}

#[test]
fn a_parallel_command_colors_each_chunk_it_prints_and_nothing_else() {
    let (_, result) = run_one("par-colored");
    let output = output_of(&result);
    assert!(output.contains("\x1b[32ma\n\x1b[39m"), "{output:?}");
    // Its end of output is not a chunk
    assert!(!output.contains("\x1b[32m\x1b[39m"), "{output:?}");
    assert!(!output.contains("\x1b[31m"), "{output:?}");
}

#[test]
fn prefixed_output_streams_each_line_after_the_project_to_stdout() {
    let (host, result) = run_one("prefixed");
    assert_eq!(result["status"], "success");
    let mut written = calls_of(&host, "writeTaskOutput");
    written.sort_by_key(|w| w["chunk"].as_str().unwrap().to_string());
    // The command `runTask` logs, and no header: run-commands streams
    // nothing itself
    assert_eq!(
        written,
        [
            json!({ "chunk": "\n> nx run prefixed:t\n\n", "stderr": false }),
            json!({ "chunk": "prefixed: hi\n", "stderr": false }),
            json!({ "chunk": "prefixed: there\n", "stderr": false }),
        ]
    );
}

#[test]
fn the_ready_when_warning_is_prefixed_too() {
    let (host, _) = run_one("prefixed-early");
    let written: Vec<Value> = calls_of(&host, "writeTaskOutput");
    assert_eq!(
        written,
        [
            json!({ "chunk": "\n> nx run prefixed-early:t\n\n", "stderr": false }),
            json!({ "chunk": "prefixed-early: a\n", "stderr": false }),
            json!({
                "chunk": "prefixed-early: Warning: command \"echo a\" exited before printing the readyWhen text \"never\"\n",
                "stderr": false
            }),
        ]
    );
}

/// What `batchTaskResult` and `batchResults` make of a worker's result
fn batch_report(task: &str, result: &Value) -> Value {
    json!({
        "taskId": task,
        "success": result["success"].as_bool().unwrap_or(false),
        "status": result["status"],
        "terminalOutput": result["terminalOutput"],
        "startTime": result["startTime"],
        "endTime": result["endTime"],
    })
}

fn worker_json(script: &str) -> Value {
    json!({
        "argv": ["/bin/sh", "-c", script],
        "cwd": "/",
        "env": { "PATH": std::env::var("PATH").unwrap_or_default() },
        "message": r#"{"type":0}"#,
        "capturePath": null,
    })
}

#[test]
fn a_batch_js_stopped_before_its_fork_stops_each_task_at_rust_s_stamp() {
    let host = FakeHost {
        batch_start: json!({ "stopped": true }),
        ..Default::default()
    };
    let (host, o) = orchestrator(host, Arc::default(), false, false, &[("a", NONE)], 1, false);
    let results = block_on(o.run_batch_worker(&batch_of(&[0]))).unwrap();
    assert_eq!(results[0].status, TaskStatus::Stopped);
    assert!(o.live_pids().lock().unwrap().is_empty());
    let [ended] = calls_of(&host, "setEndTime").try_into().unwrap();
    assert_eq!(o.st.borrow().times[&0].1, ended["endTime"].as_f64());
}

#[test]
fn a_batch_task_s_report_sets_its_times_as_js_does() {
    let (host, o) = orchestrator(
        FakeHost::default(),
        Arc::default(),
        false,
        false,
        &[("a", NONE)],
        1,
        false,
    );
    o.st().times.insert(0, (Some(1.0), Some(2.0)));
    block_on(o.apply_batch_task_result(
        r#"{"type":1,"task":"a","result":{"success":true,"startTime":5}}"#,
    ))
    .unwrap();
    assert_eq!(o.st.borrow().times[&0], (Some(5.0), None));
    assert_eq!(
        calls_of(&host, "reportBatchTask"),
        [json!({
            "taskId": "a",
            "status": "success",
            "terminalOutput": "",
            "print": true,
            "startTime": 5.0,
            "endTime": null,
        })]
    );
}

#[test]
fn a_batch_task_s_report_prints_nothing_when_skipped_or_grouped() {
    let report = |configure: Option<fn(&mut OrchestratorConfig)>, result: &str| {
        let host = FakeHost {
            configure,
            ..Default::default()
        };
        let (host, o) = orchestrator(host, Arc::default(), false, false, &[("a", NONE)], 1, false);
        let message = format!(r#"{{"type":1,"task":"a","result":{result}}}"#);
        block_on(o.apply_batch_task_result(&message)).unwrap();
        calls_of(&host, "reportBatchTask")[0].clone()
    };
    let skipped = report(None, r#"{"success":false,"status":"skipped"}"#);
    assert_eq!(
        (&skipped["status"], &skipped["print"]),
        (&json!("skipped"), &json!(false))
    );
    let grouped = report(
        Some(|c| c.group_batch_output = true),
        r#"{"success":false,"terminalOutput":"no"}"#,
    );
    assert_eq!(
        (&grouped["status"], &grouped["print"]),
        (&json!("failure"), &json!(false))
    );
}

#[test]
fn a_batch_task_reported_with_an_unknown_status_fails() {
    let (host, o) = orchestrator(
        FakeHost::default(),
        Arc::default(),
        false,
        false,
        &[("a", NONE)],
        1,
        false,
    );
    block_on(o.apply_batch_task_result(
        r#"{"type":1,"task":"a","result":{"success":true,"status":"odd"}}"#,
    ))
    .unwrap();
    assert_eq!(calls_of(&host, "reportBatchTask")[0]["status"], "failure");
}

#[test]
fn a_batch_captures_its_workers_output_only_where_it_is_not_printed_as_it_comes() {
    let captures = |configure: Option<fn(&mut OrchestratorConfig)>| {
        let host = FakeHost {
            configure,
            ..Default::default()
        };
        let (_, o) = orchestrator(host, Arc::default(), false, false, &[("a", NONE)], 1, false);
        o.captures_batch_output()
    };
    assert!(!captures(None));
    assert!(captures(Some(|c| c.group_batch_output = true)));
    assert!(captures(Some(|c| c.tui_enabled = true)));
    assert!(captures(Some(|c| c.prints_task_output = false)));
}

/// What `finish_batch` had JS render; Rust writes none of it itself
fn renders(host: &FakeHost) -> Vec<Value> {
    assert!(calls_of(host, "writeTaskOutput").is_empty());
    assert!(calls_of(host, "printTaskTerminalOutput").is_empty());
    calls_of(host, "renderBatch")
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

#[test]
fn a_grouped_batch_folds_its_workers_log_above_its_tasks_when_one_failed() {
    let dir = assert_fs::TempDir::new().unwrap();
    let capture = dir.path().join("exec-1.log");
    let (host, o) = grouped_batch(&[("a", NONE), ("b", NONE)]);
    let message = r#"{"type":2,"results":{"a":{"success":true,"terminalOutput":"A"},"b":{"success":false,"terminalOutput":"B","startTime":3,"endTime":4}}}"#;
    for _ in 0..2 {
        // Past one 64 KB chunk: a fold written a chunk a call could take in
        // another task's output
        std::fs::write(&capture, "x".repeat(100 * 1024)).unwrap();
        let results =
            block_on(o.finish_batch(&batch_of(&[0, 1]), ended(Some(message), None, &capture)))
                .unwrap();
        let statuses: Vec<_> = results.iter().map(|r| (r.status, r.code)).collect();
        assert_eq!(
            statuses,
            [(TaskStatus::Success, 0), (TaskStatus::Failure, 1)]
        );
        // Printed in the fold, so not announced
        assert!(!capture.exists());
    }
    let path = capture.to_string_lossy();
    let render = |label: &str| {
        json!({
            "batchId": "exec 1",
            "fold": {
                "label": label,
                "worst": "failure",
                "capturedOutputPath": path,
                "trailer": null,
                "redirects": [],
            },
            "prints": [
                { "taskId": "a", "status": "success", "terminalOutput": "A" },
                { "taskId": "b", "status": "failure", "terminalOutput": "B" },
            ],
        })
    };
    assert_eq!(
        renders(&host),
        [render("batch exec 1"), render("batch exec 1:2")]
    );
    assert_eq!(o.st.borrow().times[&1], (Some(3.0), Some(4.0)));
}

#[test]
fn a_grouped_batch_that_succeeded_prints_its_tasks_without_its_log() {
    let dir = assert_fs::TempDir::new().unwrap();
    let capture = dir.path().join("exec-1.log");
    std::fs::write(&capture, "worker\n").unwrap();
    let (host, o) = grouped_batch(&[("a", NONE)]);
    let message = r#"{"type":2,"results":{"a":{"success":true}}}"#;
    block_on(o.finish_batch(&batch_of(&[0]), ended(Some(message), None, &capture))).unwrap();
    let render = renders(&host);
    assert_eq!(render.len(), 1);
    assert_eq!(render[0]["fold"], Value::Null);
    assert_eq!(render[0]["prints"].as_array().unwrap().len(), 1);
    assert!(!capture.exists());
}

#[test]
fn a_crashed_batch_fails_each_task_with_the_error_folded_under_its_log() {
    let dir = assert_fs::TempDir::new().unwrap();
    let capture = dir.path().join("exec-1.log");
    std::fs::write(&capture, "log\n").unwrap();
    let (host, o) = grouped_batch(&[("a", NONE), ("fork-b", NONE)]);
    let results =
        block_on(o.finish_batch(&batch_of(&[0, 1]), ended(None, Some("boom"), &capture))).unwrap();
    let outcomes: Vec<_> = results
        .iter()
        .map(|r| (r.status, r.terminal_output.as_deref()))
        .collect();
    assert_eq!(
        outcomes,
        [
            (TaskStatus::Failure, Some("boom")),
            (TaskStatus::Failure, Some("boom"))
        ]
    );
    assert_eq!(
        renders(&host),
        [json!({
            "batchId": "exec 1",
            "fold": {
                "label": "batch exec 1",
                "worst": "failure",
                "capturedOutputPath": capture.to_string_lossy(),
                "trailer": "boom",
                "redirects": [
                    { "taskId": "a", "status": "failure" },
                    { "taskId": "fork-b", "status": "failure" },
                ],
            },
            "prints": [],
        })]
    );
    assert!(!capture.exists());
}

#[test]
fn a_batch_stopped_mid_run_stops_each_task_without_the_exit_error() {
    let dir = assert_fs::TempDir::new().unwrap();
    let capture = dir.path().join("exec-1.log");
    std::fs::write(&capture, "part").unwrap();
    let (host, o) = grouped_batch(&[("a", NONE)]);
    o.request_stop();
    let results =
        block_on(o.finish_batch(&batch_of(&[0]), ended(None, Some("killed"), &capture))).unwrap();
    assert_eq!(results[0].status, TaskStatus::Stopped);
    assert_eq!(results[0].terminal_output.as_deref(), Some(""));
    assert_eq!(calls_of(&host, "setEndTime").len(), 1);
    let render = renders(&host);
    assert_eq!(render[0]["fold"]["worst"], "stopped");
    assert_eq!(render[0]["fold"]["trailer"], Value::Null);
    assert_eq!(
        render[0]["fold"]["redirects"],
        json!([{ "taskId": "a", "status": "stopped" }])
    );
}

#[test]
fn a_grouped_batch_s_fold_takes_its_worst_status_and_shows_only_where_asked() {
    // The fold `finish_batch` hands JS, if any
    let fold = |statuses: [&str; 2], crashed: bool, configure: fn(&mut OrchestratorConfig)| {
        let dir = assert_fs::TempDir::new().unwrap();
        let capture = dir.path().join("exec-1.log");
        std::fs::write(&capture, "log\n").unwrap();
        let host = FakeHost {
            configure: Some(configure),
            ..Default::default()
        };
        let (host, o) = orchestrator(
            host,
            Arc::default(),
            false,
            false,
            &[("a", NONE), ("b", NONE)],
            1,
            false,
        );
        let results: serde_json::Map<String, Value> = ["a", "b"]
            .into_iter()
            .zip(statuses)
            .map(|(id, s)| (id.into(), json!({ "success": s == "success", "status": s })))
            .collect();
        let message = json!({ "type": 2, "results": results }).to_string();
        let end = if crashed {
            ended(None, Some("boom"), &capture)
        } else {
            ended(Some(&message), None, &capture)
        };
        block_on(o.finish_batch(&batch_of(&[0, 1]), end)).unwrap();
        calls_of(&host, "renderBatch")
            .first()
            .map(|r| r["fold"].clone())
            .filter(|f| !f.is_null())
    };
    let worst = |statuses, configure| fold(statuses, false, configure).map(|f| f["worst"].clone());
    let grouped: fn(&mut OrchestratorConfig) = |c| c.group_batch_output = true;
    assert_eq!(
        worst(["stopped", "failure"], grouped),
        Some(json!("failure"))
    );
    assert_eq!(
        worst(["skipped", "stopped"], grouped),
        Some(json!("stopped"))
    );
    assert_eq!(
        worst(["success", "skipped"], grouped),
        Some(json!("skipped"))
    );
    assert_eq!(worst(["success", "success"], grouped), None);
    let full: fn(&mut OrchestratorConfig) = |c| {
        c.group_batch_output = true;
        c.prints_full_task_output = true;
    };
    assert_eq!(worst(["success", "success"], full), Some(json!("success")));
    let summary: fn(&mut OrchestratorConfig) = |c| {
        c.group_batch_output = true;
        c.prints_task_output = false;
    };
    assert_eq!(fold(["failure", "failure"], false, summary), None);
    assert_eq!(fold(["failure", "failure"], true, summary), None);
}

#[test]
fn a_batch_hands_the_life_cycle_its_log_when_a_task_failed_and_it_was_not_printed() {
    let finish = |content: &str, success: bool| {
        let dir = assert_fs::TempDir::new().unwrap();
        let capture = dir.path().join("exec-1.log");
        std::fs::write(&capture, content).unwrap();
        let host = FakeHost {
            configure: Some(|c| c.prints_task_output = false),
            ..Default::default()
        };
        let (host, o) = orchestrator(host, Arc::default(), false, false, &[("a", NONE)], 1, false);
        let message = format!(r#"{{"type":2,"results":{{"a":{{"success":{success}}}}}}}"#);
        block_on(o.finish_batch(&batch_of(&[0]), ended(Some(&message), None, &capture))).unwrap();
        let announced = calls_of(&host, "batchOutputAvailable");
        assert_eq!(capture.exists(), !announced.is_empty());
        announced
    };
    let announced = finish("log", false);
    assert_eq!(announced.len(), 1);
    assert_eq!(announced[0]["batchId"], "exec 1");
    assert!(finish("log", true).is_empty());
    // A capture that failed on its first write holds nothing to read
    assert!(finish("", false).is_empty());
}

#[test]
fn a_batch_stopped_while_it_starts_forks_no_worker() {
    let host = FakeHost {
        batch_start: json!({ "fork": worker_json(REPORTS) }),
        ..Default::default()
    };
    let (host, o) = orchestrator(host, Arc::default(), false, false, &[("a", NONE)], 1, false);
    o.request_stop();
    let results = block_on(o.run_batch_worker(&batch_of(&[0]))).unwrap();
    assert_eq!(results[0].status, TaskStatus::Stopped);
    assert!(o.live_pids().lock().unwrap().is_empty());
    assert!(calls_of(&host, "batchResults").is_empty());
}

#[test]
fn a_batch_streams_its_workers_output_where_it_is_printed_as_it_comes() {
    let dir = assert_fs::TempDir::new().unwrap();
    let capture = dir.path().join("exec-1.log");
    let mut fork = worker_json(REPORTS);
    // JS mints a capture path for every batch
    fork["capturePath"] = json!(capture.to_string_lossy());
    let host = FakeHost {
        batch_start: json!({ "fork": fork }),
        ..Default::default()
    };
    let (host, o) = orchestrator(host, Arc::default(), false, false, &[("a", NONE)], 1, false);
    block_on(async {
        o.run_batch_worker(&batch_of(&[0])).await.unwrap();
        until(|| o.batch_pids.lock().unwrap().is_empty()).await;
    });
    let written: String = calls_of(&host, "writeTaskOutput")
        .iter()
        .map(|c| c["chunk"].as_str().unwrap())
        .collect();
    assert!(written.contains("out\n"), "{written}");
    assert!(!capture.exists());
}

#[test]
fn a_forked_batch_resolves_to_what_its_worker_reported() {
    let host = FakeHost {
        batch_start: json!({ "fork": worker_json(REPORTS) }),
        ..Default::default()
    };
    let (host, o) = orchestrator(host, Arc::default(), false, false, &[("a", NONE)], 1, false);
    let results = block_on(async {
        let results = o.run_batch_worker(&batch_of(&[0])).await;
        until(|| o.batch_pids.lock().unwrap().is_empty()).await;
        results
    })
    .unwrap();
    assert_eq!(results[0].status, TaskStatus::Success);
    assert_eq!(
        calls_of(&host, "batchResults"),
        [json!({ "message": r#"{"type":2,"results":{"a":{"success":true}}}"# })]
    );
}

#[test]
fn a_batch_worker_that_sends_what_is_not_json_fails_the_batch() {
    // Ends once it is disconnected
    let script = r#"read -r line <&3; echo '{"type":1,"task":"a"' >&3; cat <&3 >/dev/null"#;
    let (_, o) = orchestrator(
        FakeHost::default(),
        Arc::default(),
        false,
        false,
        &[("a", NONE)],
        1,
        false,
    );
    let end = block_on(async {
        let end = o
            .fork_batch_worker(&batch_of(&[0]), worker(script, None))
            .await;
        until(|| o.batch_pids.lock().unwrap().is_empty()).await;
        end
    });
    assert_eq!(end.message, None);
    let error = end.error.unwrap();
    assert!(
        error.starts_with(r#""exec" sent a message that is not JSON"#),
        "{error}"
    );
}

const REPORTS: &str = r#"
    read -r line <&3
    [ "$line" = '{"type":0}' ] || exit 9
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
        until(|| o.batch_pids.lock().unwrap().is_empty()).await;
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
        calls_of(&host, "batchTaskResult"),
        [json!({ "message": r#"{"type":1,"task":"a","result":{"success":true}}"# })]
    );
    assert_eq!(
        calls_of(&host, "sendToParent"),
        [json!({ "message": r#"{"custom":1}"# })]
    );
    assert!(calls_of(&host, "writeTaskOutput").is_empty());
    assert!(o.live_pids().lock().unwrap().is_empty());
}

#[test]
fn a_batch_workers_output_is_written_as_it_comes_when_not_captured() {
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
            .fork_batch_worker(&batch_of(&[0]), worker(REPORTS, None))
            .await;
        assert_eq!(end.captured_output_path, None);
        until(|| o.batch_pids.lock().unwrap().is_empty()).await;
    });
    let mut written = calls_of(&host, "writeTaskOutput");
    written.sort_by_key(|w| w["chunk"].as_str().unwrap().to_string());
    assert_eq!(
        written,
        [
            json!({ "chunk": "after\n", "stderr": false }),
            json!({ "chunk": "err\n", "stderr": true }),
            json!({ "chunk": "out\n", "stderr": false }),
        ]
    );
}

#[test]
fn a_batch_worker_that_exits_without_results_fails_the_batch() {
    let dir = assert_fs::TempDir::new().unwrap();
    let capture = dir.path().join("exec-1.log");
    let script = "read -r line <&3; echo 'worker blew up' >&2; exit 3";
    let (_, o) = orchestrator(
        FakeHost::default(),
        Arc::default(),
        false,
        false,
        &[("a", NONE)],
        1,
        false,
    );
    let end = block_on(o.fork_batch_worker(&batch_of(&[0]), worker(script, Some(&capture))));
    assert_eq!(end.message, None);
    assert_eq!(
        end.error.as_deref(),
        Some(r#""exec" exited unexpectedly with code: 3"#)
    );
    assert_eq!(
        std::fs::read_to_string(&capture).unwrap(),
        "worker blew up\n"
    );
    assert!(o.batch_pids.lock().unwrap().is_empty());
}

#[test]
fn a_batch_worker_that_cannot_start_fails_the_batch() {
    let (_, o) = orchestrator(
        FakeHost::default(),
        Arc::default(),
        false,
        false,
        &[("a", NONE)],
        1,
        false,
    );
    let mut fork = worker("", None);
    fork.argv = vec!["/nonexistent/node".into()];
    let end = block_on(o.fork_batch_worker(&batch_of(&[0]), fork));
    assert!(end.error.unwrap().starts_with("spawn /nonexistent/node"));
}

#[test]
fn cleanup_kills_a_batch_worker_that_outlives_its_results() {
    let script = r#"read -r line <&3; echo '{"type":2,"results":{}}' >&3; exec sleep 30"#;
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
        let end = o
            .fork_batch_worker(&batch_of(&[0]), worker(script, None))
            .await;
        assert_eq!(end.message.as_deref(), Some(r#"{"type":2,"results":{}}"#));
        assert_eq!(o.batch_pids.lock().unwrap().len(), 1);
        o.cleanup().await.unwrap();
        until(|| o.batch_pids.lock().unwrap().is_empty()).await;
    });
}
