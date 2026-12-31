//! The fake JS host: what each host call answers, and the plans and
//! messages it gives

use super::*;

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
pub(super) fn plan(id: &str) -> Value {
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
pub(super) fn server_ready_when(id: &str, ready_when: Value) -> Arc<ReadyWhenInputs> {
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
pub(super) fn run_commands_input(id: &str) -> Option<String> {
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
pub(super) fn fork_message(id: &str) -> String {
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
pub(super) fn fork_argv(ids: &[&str]) -> Vec<String> {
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

pub(super) fn task_ids(payload: &Value) -> Vec<String> {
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

pub(super) fn js_handle(host: &Rc<FakeHost>, id: &str) -> Option<Rc<dyn JsHandle>> {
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
