//! The TS host's cases against a fake worker on a real socket. The spawned
//! process only stands in for the worker's lifetime; the test answers on the
//! socket it would listen on.

use serde_json::{Value, json};
use std::collections::HashMap;
use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tempfile::TempDir;
use tokio::net::UnixListener;

const GRACE: Duration = Duration::from_millis(50);

/// Waits out the grace period a worker no session needs stays up for.
async fn past_grace() {
    tokio::time::sleep(GRACE * 4).await;
}

use super::error::{Failure, PluginHostError};
use super::host::{
    MESSAGE_TIMEOUT, OutputStream, PluginHost, PluginHostHooks, PluginHostOptions, WorkerTemplate,
};
use super::lifecycle::{PluginHook, PluginPhase};
use super::messages::{CreateNodesResults, MaybeStubbedPostTasksExecutionContext};
use crate::native::daemon::messages::EmitLogLevel;
use crate::native::ipc::framing::{read_frame, write_frame};
use crate::native::ipc::message_pack;
use crate::native::ipc::value::DaemonValue;
use crate::native::models::nx_json::PluginConfiguration;
use crate::native::models::plugins::{
    CreateNodesContext, PostTasksExecutionContext, PreTasksExecutionContext,
};

enum Out {
    /// A message; a result gets the request's `tx` unless it names one.
    Message(Value),
    Raw(&'static [u8]),
}

type Behavior = Arc<dyn Fn(&Value) -> Vec<Out> + Send + Sync>;

struct Fake {
    temp: TempDir,
    socket_path: PathBuf,
    requests: Arc<Mutex<Vec<Value>>>,
    connections: Arc<Mutex<usize>>,
}

impl Fake {
    fn new(behavior: impl Fn(&Value) -> Vec<Out> + Send + Sync + 'static) -> Self {
        let temp = TempDir::new().unwrap();
        let socket_path = temp.path().join("plugin.sock");
        let fake = Self {
            temp,
            socket_path,
            requests: Arc::default(),
            connections: Arc::default(),
        };
        fake.listen(Arc::new(behavior));
        fake
    }

    fn listen(&self, behavior: Behavior) {
        let listener = UnixListener::bind(&self.socket_path).unwrap();
        let requests = self.requests.clone();
        let connections = self.connections.clone();
        tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                *connections.lock().unwrap() += 1;
                let (mut reader, mut writer) = stream.into_split();
                let behavior = behavior.clone();
                let requests = requests.clone();
                tokio::spawn(async move {
                    while let Ok(Some(frame)) = read_frame(&mut reader, None).await {
                        let request: Value = message_pack::deserialize(&frame, None).unwrap();
                        requests.lock().unwrap().push(request.clone());
                        for out in behavior(&request) {
                            let bytes = match out {
                                Out::Message(mut message) => {
                                    if message.get("tx").is_none() {
                                        message["tx"] = request["tx"].clone();
                                    }
                                    message_pack::encode(&message).unwrap()
                                }
                                Out::Raw(bytes) => {
                                    use tokio::io::AsyncWriteExt;
                                    writer.write_all(bytes).await.unwrap();
                                    continue;
                                }
                            };
                            write_frame(&mut writer, &bytes).await.unwrap();
                        }
                    }
                });
            }
        });
    }

    /// Starts `script` under `sh`, with the socket path as its `$1`.
    fn options(&self, script: &str) -> PluginHostOptions {
        let socket_path = self.socket_path.clone();
        PluginHostOptions {
            name: "resolved-plugin".into(),
            plugin: PluginConfiguration::Name("my-plugin".into()),
            root: "/repo".into(),
            plugin_path: "/repo/plugin.js".into(),
            should_register_ts_transpiler: false,
            workspace_root: "/repo".into(),
            message_timeout: MESSAGE_TIMEOUT,
            max_message_size: None,
            shutdown_grace: GRACE,
            worker: WorkerTemplate {
                program: "/bin/sh".into(),
                args: vec!["-c".into(), script.into(), "sh".into()],
                socket_arg: 3,
                cwd: self.temp.path().to_path_buf(),
            },
            socket_path: Arc::new(move || Ok(socket_path.clone())),
        }
    }

    fn worker(&self) -> PluginHostOptions {
        self.options("sleep 10")
    }

    fn host(&self) -> PluginHost {
        PluginHost::new(self.worker(), PluginHostHooks::default(), HashMap::new())
    }

    fn requests(&self) -> Vec<Value> {
        self.requests.lock().unwrap().clone()
    }

    fn types(&self) -> Vec<String> {
        self.requests()
            .iter()
            .map(|r| r["type"].as_str().unwrap().to_string())
            .collect()
    }
}

fn loads(hooks: Value) -> impl Fn(&Value) -> Vec<Out> + Send + Sync {
    move |request| match request["type"].as_str().unwrap() {
        "load" => {
            let mut payload = json!({ "name": "my-plugin", "success": true });
            payload
                .as_object_mut()
                .unwrap()
                .extend(hooks.as_object().unwrap().clone());
            vec![Out::Message(
                json!({ "type": "loadResult", "payload": payload }),
            )]
        }
        kind => vec![Out::Message(json!({
            "type": format!("{kind}Result"),
            "payload": answer(kind, &request["payload"]),
        }))],
    }
}

/// A typed answer for each hook, shaped as the worker sends it.
fn answer(kind: &str, payload: &Value) -> Value {
    match kind {
        "createNodes" => {
            let results: Vec<Value> = payload["configFiles"]
                .as_array()
                .unwrap()
                .iter()
                .map(|file| json!(["my-plugin", file, { "projects": { "a": { "name": "a" } } }]))
                .collect();
            json!({ "success": true, "result": results })
        }
        "createDependencies" => json!({
            "success": true,
            "dependencies": [{ "type": "static", "source": "a", "target": "b" }],
        }),
        "createMetadata" => json!({ "success": true, "metadata": {} }),
        "preTasksExecution" => json!({ "success": true, "mutations": { "A": "1" } }),
        _ => json!({ "success": true }),
    }
}

async fn create_nodes(host: &PluginHost) -> Result<Option<CreateNodesResults>, Failure> {
    let context = CreateNodesContext {
        workspace_root: "/repo".into(),
        ..Default::default()
    };
    host.create_nodes(vec!["a/project.json".into()], context, false)
        .await
}

async fn pre_tasks(
    host: &PluginHost,
) -> Result<Option<indexmap::IndexMap<String, String>>, Failure> {
    let context = PreTasksExecutionContext {
        id: "run".into(),
        workspace_root: "/repo".into(),
        ..Default::default()
    };
    host.pre_tasks_execution(context).await
}

async fn post_tasks(host: &PluginHost) -> Result<(), Failure> {
    let context = MaybeStubbedPostTasksExecutionContext {
        context: PostTasksExecutionContext {
            id: "run".into(),
            workspace_root: "/repo".into(),
            ..Default::default()
        },
        stubbed_terminal_outputs: None,
    };
    host.post_tasks_execution(context).await
}

fn host_error(result: Result<impl std::fmt::Debug, Failure>) -> PluginHostError {
    result.unwrap_err().host().expect("a host failure").clone()
}

#[tokio::test]
async fn loads_the_plugin_and_answers_its_hooks() {
    let fake = Fake::new(loads(json!({
        "createNodesPattern": "**/project.json",
        "hasPreTasksExecution": true,
        "hasPostTasksExecution": true,
    })));
    let host = fake.host();

    let result = host.load().await.unwrap();
    assert_eq!(result.name, "my-plugin");
    assert_eq!(
        result.create_nodes_pattern.as_deref(),
        Some("**/project.json")
    );
    assert!(host.alive());

    let results = create_nodes(&host).await.unwrap().unwrap();
    assert_eq!(results.len(), 1);
    assert_eq!(results[0].0, "my-plugin");
    assert_eq!(results[0].1, "a/project.json");
    let projects = results[0].2.projects.as_ref().unwrap();
    assert_eq!(projects["a"].name.as_deref(), Some("a"));
    assert_eq!(pre_tasks(&host).await.unwrap().unwrap()["A"], "1");

    let requests = fake.requests();
    assert_eq!(requests[0]["type"], "load");
    assert_eq!(requests[0]["payload"]["plugin"], "my-plugin");
    assert_eq!(requests[0]["payload"]["name"], "resolved-plugin");
    assert_eq!(requests[1]["workspaceRoot"], "/repo");
    let pid = host.pid().unwrap();
    assert_eq!(requests[1]["tx"], format!("my-plugin:{pid}:createNodes:1"));
    // Post-task hooks keep it up after the graph.
    assert!(host.alive());
}

#[tokio::test]
async fn a_graph_only_plugin_shuts_down_after_the_graph_and_restarts_when_called() {
    let fake = Fake::new(loads(json!({ "createNodesPattern": "**/x" })));
    let host = fake.host();
    host.load().await.unwrap();

    create_nodes(&host).await.unwrap();
    assert!(host.alive());
    past_grace().await;
    assert!(!host.alive());

    create_nodes(&host).await.unwrap().unwrap();
    assert_eq!(fake.types(), ["load", "createNodes", "load", "createNodes"]);
    assert_eq!(*fake.connections.lock().unwrap(), 2);
}

#[tokio::test]
async fn a_plugin_without_graph_hooks_stops_until_tasks_run() {
    let fake = Fake::new(loads(json!({ "hasPostTasksExecution": true })));
    let spawned = Arc::new(Mutex::new(0));
    let hooks = PluginHostHooks {
        on_spawned: Some({
            let spawned = spawned.clone();
            Arc::new(move |_| *spawned.lock().unwrap() += 1)
        }),
        ..Default::default()
    };
    let host = PluginHost::new(fake.worker(), hooks, HashMap::new());
    host.load().await.unwrap();
    assert!(!host.alive());

    // Concurrent callers share one restart.
    let (a, b) = tokio::join!(post_tasks(&host), post_tasks(&host),);
    a.unwrap();
    b.unwrap();
    assert_eq!(*spawned.lock().unwrap(), 2);
    past_grace().await;
    assert!(!host.alive());
}

#[tokio::test]
async fn a_respawned_worker_that_withdrew_a_hook_answers_with_nothing() {
    let loaded = Arc::new(Mutex::new(0));
    let fake = Fake::new({
        let loaded = loaded.clone();
        move |request| {
            if request["type"] == "load" {
                *loaded.lock().unwrap() += 1;
                let has = *loaded.lock().unwrap() == 1;
                return loads(json!({ "hasPreTasksExecution": has }))(request);
            }
            loads(json!({}))(request)
        }
    });
    let host = fake.host();
    host.load().await.unwrap();

    let answer = pre_tasks(&host).await.unwrap();
    assert!(answer.is_none());
    assert_eq!(fake.types(), ["load", "load"]);
}

#[tokio::test]
async fn a_failed_load_rejects_with_the_plugins_error_and_stops_the_worker() {
    let fake = Fake::new(|_| {
        vec![Out::Message(json!({
            "type": "loadResult",
            "payload": { "success": false, "error": { "message": "no such plugin" } },
        }))]
    });
    let host = fake.host();
    match host.load().await {
        Err(Failure::Worker(error)) => assert_eq!(
            error.get("message").and_then(DaemonValue::as_str),
            Some("no such plugin")
        ),
        other => panic!("{other:?}"),
    }
    assert!(host.pid().is_none());
}

#[tokio::test]
async fn a_worker_that_exits_before_connecting_says_how() {
    let fake = Fake::new(|_| vec![]);
    std::fs::remove_file(&fake.socket_path).unwrap();
    let host = PluginHost::new(
        fake.options("exit 78"),
        PluginHostHooks::default(),
        HashMap::new(),
    );

    let error = host_error(host.load().await);
    assert_eq!(
        error.to_string(),
        "Plugin worker for \"resolved-plugin\" exited (exit code 78) before the connection was established."
    );
    assert_eq!(error.exit().unwrap().code, Some(78));
}

#[tokio::test]
async fn a_refused_connection_stops_polling_and_names_the_errno() {
    let fake = Fake::new(|_| vec![]);
    let dir = fake.temp.path();
    std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o000)).unwrap();
    let mut options = fake.worker();
    options.worker.cwd = "/".into();
    let host = PluginHost::new(options, PluginHostHooks::default(), HashMap::new());

    let error = host_error(host.load().await);
    std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700)).unwrap();
    assert_eq!(
        error.to_string(),
        format!(
            "The operating system refused the connection to the plugin worker for \"resolved-plugin\" (connect EACCES {}).",
            fake.socket_path.display()
        )
    );
}

#[tokio::test]
async fn a_worker_that_dies_fails_what_it_was_asked() {
    let fake = Fake::new(|request| match request["type"].as_str().unwrap() {
        "load" => loads(json!({ "createNodesPattern": "**/x" }))(request),
        _ => vec![],
    });
    let host = fake.host();
    host.load().await.unwrap();
    let pid = host.pid().unwrap();

    let call = create_nodes(&host);
    let kill = async {
        tokio::time::sleep(Duration::from_millis(100)).await;
        nix::sys::signal::kill(
            nix::unistd::Pid::from_raw(pid as i32),
            nix::sys::signal::Signal::SIGTERM,
        )
        .unwrap();
    };
    let (result, ()) = tokio::join!(call, kill);
    assert_eq!(
        host_error(result).to_string(),
        "Plugin worker \"my-plugin\" exited unexpectedly (killed by SIGTERM)."
    );
    assert!(!host.alive());
}

#[tokio::test]
async fn a_json_message_drops_the_connection() {
    let fake = Fake::new(|request| match request["type"].as_str().unwrap() {
        "load" => loads(json!({ "createNodesPattern": "**/x" }))(request),
        _ => vec![Out::Raw(
            br#"NX_MSG_50:{"type":"createNodesResult","tx":"x","payload":{}}"#,
        )],
    });
    let host = fake.host();
    host.load().await.unwrap();

    let error = host_error(create_nodes(&host).await);
    assert_eq!(
        error.to_string(),
        "Plugin worker \"my-plugin\" sent a message the host could not read, so its connection was dropped. It sent a JSON message; the native plugin host reads only MessagePack."
    );
    assert!(!host.alive());
}

#[tokio::test]
async fn a_frame_the_host_cannot_read_drops_the_connection() {
    let fake = Fake::new(|request| match request["type"].as_str().unwrap() {
        "load" => loads(json!({ "createNodesPattern": "**/x" }))(request),
        _ => vec![Out::Raw(b"garbage")],
    });
    let host = fake.host();
    host.load().await.unwrap();

    let error = host_error(create_nodes(&host).await);
    assert!(matches!(error, PluginHostError::Framing(_)));
    assert!(error.to_string().starts_with(
        "Plugin worker \"my-plugin\" sent a message the host could not read, so its connection was dropped. Expected a message to begin with 'NX_MSG_'"
    ));
    assert!(!host.alive());
}

#[tokio::test]
async fn a_request_without_an_answer_times_out() {
    let fake = Fake::new(|request| match request["type"].as_str().unwrap() {
        "load" => loads(json!({ "createNodesPattern": "**/x" }))(request),
        _ => vec![],
    });
    let host = PluginHost::new(
        PluginHostOptions {
            message_timeout: Duration::from_millis(100),
            ..fake.worker()
        },
        PluginHostHooks::default(),
        HashMap::new(),
    );
    host.load().await.unwrap();

    assert_eq!(
        host_error(create_nodes(&host).await).to_string(),
        "my-plugin timed out after 10 minutes during createNodes. As a last resort, you can set NX_PLUGIN_NO_TIMEOUTS=true to bypass this timeout."
    );
}

#[tokio::test]
async fn forwards_the_workers_logs_and_output() {
    let fake = Fake::new(|request| {
        let mut out = vec![Out::Message(json!({
            "type": "emitLog", "level": "warn", "message": "careful",
        }))];
        out.extend(loads(json!({ "createNodesPattern": "**/x" }))(request));
        out
    });
    let logs = Arc::new(Mutex::new(Vec::new()));
    let output = Arc::new(Mutex::new(Vec::new()));
    let hooks = PluginHostHooks {
        on_log: Some({
            let logs = logs.clone();
            Arc::new(move |level, message| logs.lock().unwrap().push((level, message)))
        }),
        on_output: Some({
            let output = output.clone();
            Arc::new(move |stream, chunk| output.lock().unwrap().push((stream, chunk)))
        }),
        ..Default::default()
    };
    let host = PluginHost::new(fake.options("echo hello; sleep 10"), hooks, HashMap::new());
    host.load().await.unwrap();
    tokio::time::sleep(Duration::from_millis(50)).await;

    assert_eq!(
        *logs.lock().unwrap(),
        [(EmitLogLevel::Warn, "careful".to_string())]
    );
    assert_eq!(
        *output.lock().unwrap(),
        [(OutputStream::Stdout, b"hello\n".to_vec())]
    );
}

#[tokio::test]
async fn env_reaches_only_a_running_worker() {
    let fake = Fake::new(loads(json!({ "createNodesPattern": "**/x" })));
    let host = fake.host();
    host.load().await.unwrap();

    let env = HashMap::from([("A".to_string(), "1".to_string())]);
    host.set_worker_env(env.clone(), HashMap::new())
        .await
        .unwrap();
    host.shutdown();
    host.set_worker_env(env, HashMap::new()).await.unwrap();
    assert_eq!(fake.types(), ["load", "setWorkerEnv"]);
    assert_eq!(
        fake.requests()[1]["payload"],
        json!({ "A": "1", "NX_NATIVE_EXPERIMENT": "true", "NX_USE_BINARY_SERIALIZER": "true" })
    );
}

#[tokio::test]
async fn a_worker_starts_asking_for_message_pack() {
    let fake = Fake::new(loads(json!({ "createNodesPattern": "**/x" })));
    let output = Arc::new(Mutex::new(Vec::new()));
    let hooks = PluginHostHooks {
        on_output: Some({
            let output = output.clone();
            Arc::new(move |_, chunk| output.lock().unwrap().push(chunk))
        }),
        ..Default::default()
    };
    let host = PluginHost::new(
        fake.options("echo $NX_NATIVE_EXPERIMENT $NX_USE_BINARY_SERIALIZER; sleep 10"),
        hooks,
        HashMap::from([("NX_USE_BINARY_SERIALIZER".into(), "false".into())]),
    );
    host.load().await.unwrap();
    tokio::time::sleep(Duration::from_millis(50)).await;

    assert_eq!(*output.lock().unwrap(), [b"true true\n".to_vec()]);
}

#[tokio::test]
async fn an_aborted_graph_phase_releases_the_worker() {
    let fake = Fake::new(loads(json!({
        "createNodesPattern": "**/x",
        "hasCreateDependencies": true,
    })));
    let host = fake.host();
    host.load().await.unwrap();
    create_nodes(&host).await.unwrap();
    assert!(host.alive());

    host.notify_phase_aborted(PluginPhase::Graph, PluginHook::CreateNodes);
    assert!(host.alive());
    past_grace().await;
    assert!(!host.alive());
}

#[tokio::test]
async fn a_hook_call_within_the_grace_period_keeps_the_worker() {
    let fake = Fake::new(loads(json!({ "createNodesPattern": "**/x" })));
    let host = fake.host();
    host.load().await.unwrap();

    create_nodes(&host).await.unwrap();
    tokio::time::sleep(GRACE / 2).await;
    create_nodes(&host).await.unwrap();
    tokio::time::sleep(GRACE / 2).await;
    assert!(host.alive());

    past_grace().await;
    assert!(!host.alive());
    assert_eq!(*fake.connections.lock().unwrap(), 1);
}

#[tokio::test]
async fn a_standalone_create_nodes_releases_the_worker_without_create_dependencies() {
    let fake = Fake::new(loads(json!({
        "createNodesPattern": "**/x",
        "hasCreateDependencies": true,
    })));
    let host = fake.host();
    host.load().await.unwrap();
    let context = CreateNodesContext {
        workspace_root: "/repo".into(),
        ..Default::default()
    };

    host.create_nodes(vec!["a/project.json".into()], context, true)
        .await
        .unwrap();
    past_grace().await;
    assert!(!host.alive());
}

#[tokio::test]
async fn a_graph_build_that_holds_its_session_keeps_the_worker() {
    let fake = Fake::new(loads(json!({
        "createNodesPattern": "**/x",
        "hasCreateDependencies": true,
    })));
    let host = fake.host();
    host.load().await.unwrap();

    create_nodes(&host).await.unwrap();
    past_grace().await;
    assert!(host.alive());
}

#[tokio::test]
async fn a_disposed_plugin_answers_then_stops_again() {
    let fake = Fake::new(loads(json!({
        "createNodesPattern": "**/x",
        "hasPostTasksExecution": true,
    })));
    let host = fake.host();
    host.load().await.unwrap();
    host.dispose();

    create_nodes(&host).await.unwrap().unwrap();
    assert!(!host.alive());
}

#[tokio::test]
async fn refuses_a_hook_the_plugin_did_not_register() {
    let fake = Fake::new(loads(json!({ "createNodesPattern": "**/x" })));
    let host = fake.host();
    host.load().await.unwrap();

    assert_eq!(
        host_error(post_tasks(&host).await).to_string(),
        "Hook \"postTasksExecution\" is not registered for this plugin. Registered phases: graph"
    );
}

/// Captures the worker's stdout.
fn stdout() -> (PluginHostHooks, Arc<Mutex<Vec<u8>>>) {
    let output = Arc::new(Mutex::new(Vec::new()));
    let hooks = PluginHostHooks {
        on_output: Some({
            let output = output.clone();
            Arc::new(move |stream, chunk| {
                if stream == OutputStream::Stdout {
                    output.lock().unwrap().extend(chunk);
                }
            })
        }),
        ..Default::default()
    };
    (hooks, output)
}

/// Waits for the captured stdout to read `expected`, as long as a slow
/// machine needs.
async fn read_out(output: &Mutex<Vec<u8>>, expected: &str) {
    let read = || String::from_utf8(output.lock().unwrap().clone()).unwrap();
    for _ in 0..500 {
        if read().len() >= expected.len() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(read(), expected);
}

#[tokio::test]
async fn each_worker_gets_a_new_socket_path_in_its_argv() {
    let fake = Fake::new(loads(json!({ "createNodesPattern": "**/x" })));
    let (hooks, output) = stdout();
    let mut options = fake.options("echo \"$0 $1\"; sleep 10");
    options.worker.args = vec![
        "-c".into(),
        "echo \"$0 $1\"; sleep 10".into(),
        "after".into(),
    ];
    options.worker.socket_arg = 2;
    let resolved = Arc::new(Mutex::new(0));
    options.socket_path = {
        let resolved = resolved.clone();
        let path = fake.socket_path.clone();
        Arc::new(move || {
            *resolved.lock().unwrap() += 1;
            Ok(path.clone())
        })
    };
    let host = PluginHost::new(options, hooks, HashMap::new());
    host.load().await.unwrap();
    let line = format!("{} after\n", fake.socket_path.display());
    read_out(&output, &line).await;
    create_nodes(&host).await.unwrap();
    past_grace().await;
    assert!(!host.alive());

    create_nodes(&host).await.unwrap();
    assert_eq!(*resolved.lock().unwrap(), 2);
    read_out(&output, &line.repeat(2)).await;
}

#[tokio::test]
async fn a_respawned_worker_starts_with_the_latest_spawn_env() {
    let fake = Fake::new(loads(json!({ "createNodesPattern": "**/x" })));
    let (hooks, output) = stdout();
    let host = PluginHost::new(
        fake.options("echo \"A=$A\"; sleep 10"),
        hooks,
        HashMap::from([("A".into(), "1".into())]),
    );
    host.load().await.unwrap();
    create_nodes(&host).await.unwrap();
    past_grace().await;
    assert!(!host.alive());

    host.set_worker_env(
        HashMap::from([("A".into(), "live".into())]),
        HashMap::from([("A".into(), "2".into())]),
    )
    .await
    .unwrap();
    create_nodes(&host).await.unwrap();
    read_out(&output, "A=1\nA=2\n").await;
    assert_eq!(fake.types(), ["load", "createNodes", "load", "createNodes"]);
}

#[tokio::test]
async fn a_socket_path_that_cannot_be_had_fails_the_start() {
    let fake = Fake::new(|_| vec![]);
    let mut options = fake.worker();
    options.socket_path = Arc::new(|| Err("no room".into()));
    let host = PluginHost::new(options, PluginHostHooks::default(), HashMap::new());

    let error = host_error(host.load().await);
    assert_eq!(
        error.to_string(),
        "Nx could not choose a socket path for the plugin worker for \"resolved-plugin\": no room"
    );
    assert_eq!(*fake.connections.lock().unwrap(), 0);
}

#[tokio::test]
async fn a_hook_whose_plugin_threw_rejects_with_its_error() {
    let fake = Fake::new(|request| match request["type"].as_str().unwrap() {
        "load" => loads(json!({ "createNodesPattern": "**/x" }))(request),
        _ => vec![Out::Message(json!({
            "type": "createNodesResult",
            "payload": { "success": false, "error": { "message": "boom" } },
        }))],
    });
    let host = fake.host();
    host.load().await.unwrap();

    match create_nodes(&host).await {
        Err(Failure::Worker(error)) => {
            assert_eq!(
                error.get("message").and_then(DaemonValue::as_str),
                Some("boom")
            )
        }
        other => panic!("{other:?}"),
    }
}

#[tokio::test]
async fn a_result_off_its_type_is_refused() {
    let fake = Fake::new(|request| match request["type"].as_str().unwrap() {
        "load" => loads(json!({ "createNodesPattern": "**/x" }))(request),
        _ => vec![Out::Message(json!({
            "type": "createNodesResult",
            "payload": { "success": true, "result": { "not": "an array" } },
        }))],
    });
    let host = fake.host();
    host.load().await.unwrap();

    let error = host_error(create_nodes(&host).await);
    assert!(
        error.to_string().starts_with(
            "Plugin worker \"my-plugin\" sent a createNodes result Nx could not read:"
        ),
        "{error}"
    );
}
