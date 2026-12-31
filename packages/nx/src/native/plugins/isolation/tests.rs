//! The TS client's cases against a fake worker on a real socket. The spawned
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

use super::client::{
    IsolatedPluginClient, IsolatedPluginClientHooks, IsolatedPluginClientOptions, MESSAGE_TIMEOUT,
    OutputStream,
};
use super::error::{Failure, IsolatedPluginClientError};
use super::launcher::IsolatedPluginLauncher;
use super::lifecycle::{PluginHook, PluginPhase};
use super::messages::PluginWorkerLoadPayload;
use super::messages::{CreateNodesResults, EnvMutations, MaybeStubbedPostTasksExecutionContext};
use crate::native::daemon::messages::EmitLogLevel;
use crate::native::ipc::framing::{read_frame, write_frame};
use crate::native::ipc::message_pack;
use crate::native::ipc::value::DaemonValue;
use crate::native::plugins::public_api::{
    CreateNodesContext, PostTasksExecutionContext, PreTasksExecutionContext,
};

pub(super) enum Out {
    /// A message; a result gets the request's `tx` unless it names one.
    Message(Value),
    Raw(&'static [u8]),
    /// Reads nothing more, as a worker whose plugin blocks its event loop.
    StopReading,
    HangUp,
}

type Behavior = Arc<dyn Fn(&Value) -> Vec<Out> + Send + Sync>;

pub(super) struct Fake {
    temp: TempDir,
    socket_path: PathBuf,
    pub(super) requests: Arc<Mutex<Vec<Value>>>,
    connections: Arc<Mutex<usize>>,
    /// Connections the client has ended, which is what stops a real worker.
    disconnects: Arc<Mutex<usize>>,
}

impl Fake {
    pub(super) fn new(behavior: impl Fn(&Value) -> Vec<Out> + Send + Sync + 'static) -> Self {
        let temp = TempDir::new().unwrap();
        let socket_path = temp.path().join("plugin.sock");
        let fake = Self {
            temp,
            socket_path,
            requests: Arc::default(),
            connections: Arc::default(),
            disconnects: Arc::default(),
        };
        fake.listen(Arc::new(behavior));
        fake
    }

    fn listen(&self, behavior: Behavior) {
        let listener = UnixListener::bind(&self.socket_path).unwrap();
        let requests = self.requests.clone();
        let connections = self.connections.clone();
        let disconnects = self.disconnects.clone();
        tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                *connections.lock().unwrap() += 1;
                let (mut reader, mut writer) = stream.into_split();
                let behavior = behavior.clone();
                let requests = requests.clone();
                let disconnects = disconnects.clone();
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
                                Out::StopReading => std::future::pending().await,
                                Out::HangUp => return,
                            };
                            write_frame(&mut writer, &bytes).await.unwrap();
                        }
                    }
                    *disconnects.lock().unwrap() += 1;
                });
            }
        });
    }

    /// Starts `script` under `sh`, with the socket path as its `$1`.
    fn options(&self, script: &str) -> IsolatedPluginClientOptions {
        let socket_path = self.socket_path.clone();
        IsolatedPluginClientOptions {
            load: PluginWorkerLoadPayload {
                name: "resolved-plugin".into(),
                plugin: DaemonValue::String("my-plugin".into()).into(),
                root: "/repo".into(),
                plugin_path: "/repo/plugin.js".into(),
                should_register_ts_transpiler: false,
            },
            workspace_root: "/repo".into(),
            message_timeout: MESSAGE_TIMEOUT,
            max_message_size: None,
            shutdown_grace: GRACE,
            launcher: IsolatedPluginLauncher::new(
                "/bin/sh".into(),
                vec!["-c".into(), script.into(), "sh".into()],
                3,
                self.temp.path().to_path_buf(),
                Arc::new(move || Ok(socket_path.clone())),
                HashMap::new(),
            ),
        }
    }

    pub(super) fn worker(&self) -> IsolatedPluginClientOptions {
        self.options("sleep 10")
    }

    fn client(&self) -> IsolatedPluginClient {
        IsolatedPluginClient::new(self.worker(), IsolatedPluginClientHooks::default())
    }

    /// Waits until the client has ended `count` connections, for less time than
    /// `worker` runs: its exit ends the connection too.
    async fn disconnected(&self, count: usize) {
        let ended = async {
            while *self.disconnects.lock().unwrap() < count {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        };
        tokio::time::timeout(Duration::from_secs(5), ended)
            .await
            .expect("the client left the connection open");
        assert_eq!(*self.disconnects.lock().unwrap(), count);
    }

    fn requests(&self) -> Vec<Value> {
        self.requests.lock().unwrap().clone()
    }

    pub(super) fn take_requests(&self) -> Vec<Value> {
        std::mem::take(&mut *self.requests.lock().unwrap())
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
pub(super) fn answer(kind: &str, payload: &Value) -> Value {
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

async fn create_nodes(
    client: &IsolatedPluginClient,
) -> Result<Option<CreateNodesResults>, Failure> {
    let context = CreateNodesContext {
        workspace_root: "/repo".into(),
        ..Default::default()
    };
    client
        .create_nodes(vec!["a/project.json".into()], context, false)
        .await
}

async fn pre_tasks(client: &IsolatedPluginClient) -> Result<Option<EnvMutations>, Failure> {
    let context = PreTasksExecutionContext {
        id: "run".into(),
        workspace_root: "/repo".into(),
        ..Default::default()
    };
    client.pre_tasks_execution(context).await
}

async fn post_tasks(client: &IsolatedPluginClient) -> Result<(), Failure> {
    let context = MaybeStubbedPostTasksExecutionContext {
        context: PostTasksExecutionContext {
            id: "run".into(),
            workspace_root: "/repo".into(),
            ..Default::default()
        },
        stubbed_terminal_outputs: None,
    };
    client.post_tasks_execution(context).await
}

fn client_error(result: Result<impl std::fmt::Debug, Failure>) -> IsolatedPluginClientError {
    result
        .unwrap_err()
        .client()
        .expect("a client failure")
        .clone()
}

#[tokio::test]
async fn loads_the_plugin_and_answers_its_hooks() {
    let fake = Fake::new(loads(json!({
        "createNodesPattern": "**/project.json",
        "hasPreTasksExecution": true,
        "hasPostTasksExecution": true,
    })));
    let client = fake.client();

    let result = client.load(None).await.unwrap();
    assert_eq!(result.name.read().unwrap(), "my-plugin");
    assert_eq!(
        result.create_nodes_pattern.unwrap().read().unwrap(),
        "**/project.json"
    );
    assert!(client.alive());

    let results = create_nodes(&client).await.unwrap().unwrap();
    assert_eq!(results.len(), 1);
    assert_eq!(results[0].0, "my-plugin");
    assert_eq!(results[0].1.read().unwrap(), "a/project.json");
    let projects = results[0].2.read().unwrap().projects.unwrap();
    assert_eq!(projects["a"].read().unwrap().name.as_deref(), Some("a"));
    let mutations = pre_tasks(&client).await.unwrap().unwrap();
    assert_eq!(mutations["A"], DaemonValue::String("1".into()));

    let requests = fake.requests();
    assert_eq!(requests[0]["type"], "load");
    assert_eq!(requests[0]["payload"]["plugin"], "my-plugin");
    assert_eq!(requests[0]["payload"]["name"], "resolved-plugin");
    assert_eq!(requests[1]["workspaceRoot"], "/repo");
    let pid = client.pid().unwrap();
    assert_eq!(requests[1]["tx"], format!("my-plugin:{pid}:createNodes:1"));
    // Post-task hooks keep it up after the graph.
    assert!(client.alive());
}

#[tokio::test]
async fn a_graph_only_plugin_shuts_down_after_the_graph_and_restarts_when_called() {
    let fake = Fake::new(loads(json!({ "createNodesPattern": "**/x" })));
    let client = fake.client();
    client.load(None).await.unwrap();

    create_nodes(&client).await.unwrap();
    assert!(client.alive());
    past_grace().await;
    assert!(!client.alive());
    fake.disconnected(1).await;

    create_nodes(&client).await.unwrap().unwrap();
    assert_eq!(fake.types(), ["load", "createNodes", "load", "createNodes"]);
    assert_eq!(*fake.connections.lock().unwrap(), 2);
}

#[tokio::test]
async fn calls_that_share_a_restart_reach_the_worker_in_the_order_made() {
    let fake = Fake::new(loads(json!({ "createNodesPattern": "**/x" })));
    let client = fake.client();
    client.load(None).await.unwrap();
    create_nodes(&client).await.unwrap();
    past_grace().await;
    assert!(!client.alive());

    let call = |file: &str| {
        let context = CreateNodesContext {
            workspace_root: "/repo".into(),
            ..Default::default()
        };
        client.create_nodes(vec![file.into()], context, false)
    };
    let first = call("first");
    let second = tokio::spawn(call("second"));
    // The second call's task runs first and restarts the worker.
    let restarted = async {
        while fake.types().len() < 3 {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    };
    tokio::time::timeout(Duration::from_secs(10), restarted)
        .await
        .expect("the worker was not restarted");
    past_grace().await;
    assert_eq!(fake.types(), ["load", "createNodes", "load"]);
    first.await.unwrap();
    second.await.unwrap().unwrap();

    let files: Vec<_> = fake.requests()[3..]
        .iter()
        .map(|r| r["payload"]["configFiles"][0].clone())
        .collect();
    assert_eq!(files, ["first", "second"]);
}

#[tokio::test]
async fn a_plugin_without_graph_hooks_stops_until_tasks_run() {
    let fake = Fake::new(loads(json!({ "hasPostTasksExecution": true })));
    let spawned = Arc::new(Mutex::new(0));
    let hooks = IsolatedPluginClientHooks {
        on_spawned: Some({
            let spawned = spawned.clone();
            Arc::new(move |_| *spawned.lock().unwrap() += 1)
        }),
        ..Default::default()
    };
    let client = IsolatedPluginClient::new(fake.worker(), hooks);
    client.load(None).await.unwrap();
    assert!(!client.alive());

    // Concurrent callers share one restart.
    let (a, b) = tokio::join!(post_tasks(&client), post_tasks(&client),);
    a.unwrap();
    b.unwrap();
    assert_eq!(*spawned.lock().unwrap(), 2);
    past_grace().await;
    assert!(!client.alive());
}

#[tokio::test]
async fn a_shutdown_during_a_restart_does_not_start_a_second_worker() {
    let fake = Fake::new(loads(json!({ "createNodesPattern": "**/x" })));
    let spawned = Arc::new(tokio::sync::Semaphore::new(0));
    let hooks = IsolatedPluginClientHooks {
        on_spawned: Some({
            let spawned = spawned.clone();
            Arc::new(move |_| spawned.add_permits(1))
        }),
        ..Default::default()
    };
    let client = IsolatedPluginClient::new(fake.worker(), hooks);
    client.load(None).await.unwrap();
    client.shutdown();
    spawned.acquire().await.unwrap().forget();

    let shut_down_then_call = async {
        // The restarted worker is spawned and not yet connected.
        spawned.acquire().await.unwrap().forget();
        client.shutdown();
        create_nodes(&client).await
    };
    let (a, b) = tokio::join!(create_nodes(&client), shut_down_then_call);
    a.unwrap().unwrap();
    b.unwrap().unwrap();

    assert_eq!(spawned.available_permits(), 0);
    assert_eq!(*fake.connections.lock().unwrap(), 2);
    past_grace().await;
    assert!(!client.alive());
}

#[tokio::test]
async fn a_restart_that_fails_to_load_stops_its_worker() {
    let loaded = Arc::new(Mutex::new(0));
    let fake = Fake::new(move |request| {
        *loaded.lock().unwrap() += 1;
        if *loaded.lock().unwrap() == 1 {
            return loads(json!({ "createNodesPattern": "**/x" }))(request);
        }
        vec![Out::Message(json!({
            "type": "loadResult",
            "payload": { "success": false, "error": { "message": "bad plugin" } },
        }))]
    });
    let client = fake.client();
    client.load(None).await.unwrap();
    client.shutdown();

    create_nodes(&client).await.unwrap_err();
    assert!(client.pid().is_none());
    fake.disconnected(2).await;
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
    let client = fake.client();
    client.load(None).await.unwrap();

    let answer = pre_tasks(&client).await.unwrap();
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
    let client = fake.client();
    match client.load(None).await {
        Err(Failure::Worker(error)) => assert_eq!(
            error.get("message").and_then(DaemonValue::as_str),
            Some("no such plugin")
        ),
        other => panic!("{other:?}"),
    }
    assert!(client.pid().is_none());
    fake.disconnected(1).await;
}

#[tokio::test]
async fn a_worker_that_exits_before_connecting_says_how() {
    let fake = Fake::new(|_| vec![]);
    std::fs::remove_file(&fake.socket_path).unwrap();
    let client = IsolatedPluginClient::new(
        fake.options("exit 78"),
        IsolatedPluginClientHooks::default(),
    );

    let error = client_error(client.load(None).await);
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
    options.launcher.cwd = "/".into();
    let client = IsolatedPluginClient::new(options, IsolatedPluginClientHooks::default());

    let error = client_error(client.load(None).await);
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
    let client = fake.client();
    client.load(None).await.unwrap();
    let pid = client.pid().unwrap();

    let call = create_nodes(&client);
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
        client_error(result).to_string(),
        "Plugin worker \"my-plugin\" exited unexpectedly (killed by SIGTERM)."
    );
    assert!(!client.alive());
}

/// A worker that runs until the test removes its socket file.
const UNTIL_SOCKET_REMOVED: &str = "while [ -e \"$1\" ]; do sleep 0.02; done";

/// Waits for the worker to be asked for a hook, shuts it down, then ends its
/// process and waits until that is reaped.
async fn shut_down_mid_call(fake: &Fake, client: &IsolatedPluginClient) {
    while fake.types().len() < 2 {
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    let pid = nix::unistd::Pid::from_raw(client.pid().unwrap() as i32);
    client.shutdown();
    std::fs::remove_file(&fake.socket_path).unwrap();
    while nix::sys::signal::kill(pid, None).is_ok() {
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}

#[tokio::test]
async fn a_worker_shut_down_before_it_answers_fails_the_call_when_it_exits() {
    let fake = Fake::new(|request| match request["type"].as_str().unwrap() {
        "load" => loads(json!({ "createNodesPattern": "**/x" }))(request),
        _ => vec![],
    });
    let client = IsolatedPluginClient::new(
        fake.options(UNTIL_SOCKET_REMOVED),
        IsolatedPluginClientHooks::default(),
    );
    client.load(None).await.unwrap();

    let calls = async { tokio::join!(create_nodes(&client), shut_down_mid_call(&fake, &client)) };
    let (result, ()) = tokio::time::timeout(Duration::from_secs(60), calls)
        .await
        .expect("the call should fail once the worker exits");
    assert!(matches!(
        client_error(result),
        IsolatedPluginClientError::NotConnected
    ));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_worker_shut_down_mid_call_still_delivers_its_answer() {
    let (exited, wait_for_exit) = std::sync::mpsc::channel::<()>();
    let wait_for_exit = Mutex::new(wait_for_exit);
    let fake = Fake::new(move |request| {
        if request["type"] != "load" {
            // Blocking a tokio thread outright can stall the test's timers.
            tokio::task::block_in_place(|| wait_for_exit.lock().unwrap().recv().unwrap());
        }
        loads(json!({ "createNodesPattern": "**/x" }))(request)
    });
    let client = IsolatedPluginClient::new(
        fake.options(UNTIL_SOCKET_REMOVED),
        IsolatedPluginClientHooks::default(),
    );
    client.load(None).await.unwrap();

    let exit_then_answer = async {
        shut_down_mid_call(&fake, &client).await;
        // Time for the client to see the exit before the answer it must keep.
        tokio::time::sleep(Duration::from_millis(100)).await;
        exited.send(()).unwrap();
    };
    let (result, ()) = tokio::join!(create_nodes(&client), exit_then_answer);
    assert_eq!(result.unwrap().unwrap().len(), 1);
}

#[tokio::test]
async fn a_json_message_drops_the_connection() {
    let fake = Fake::new(|request| match request["type"].as_str().unwrap() {
        "load" => loads(json!({ "createNodesPattern": "**/x" }))(request),
        _ => vec![Out::Raw(
            br#"NX_MSG_50:{"type":"createNodesResult","tx":"x","payload":{}}"#,
        )],
    });
    let client = fake.client();
    client.load(None).await.unwrap();

    let error = client_error(create_nodes(&client).await);
    assert_eq!(
        error.to_string(),
        "Plugin worker \"my-plugin\" sent a message the host could not read, so its connection was dropped. It sent a JSON message; the native plugin client reads only MessagePack."
    );
    assert!(!client.alive());
}

#[tokio::test]
async fn a_frame_the_client_cannot_read_drops_the_connection() {
    let fake = Fake::new(|request| match request["type"].as_str().unwrap() {
        "load" => loads(json!({ "createNodesPattern": "**/x" }))(request),
        _ => vec![Out::Raw(b"garbage")],
    });
    let client = fake.client();
    client.load(None).await.unwrap();

    let error = client_error(create_nodes(&client).await);
    assert!(matches!(error, IsolatedPluginClientError::Framing(_)));
    assert!(error.to_string().starts_with(
        "Plugin worker \"my-plugin\" sent a message the host could not read, so its connection was dropped. Expected a message to begin with 'NX_MSG_'"
    ));
    assert!(!client.alive());
}

#[tokio::test]
async fn a_request_without_an_answer_times_out() {
    let fake = Fake::new(|request| match request["type"].as_str().unwrap() {
        "load" => loads(json!({ "createNodesPattern": "**/x" }))(request),
        _ => vec![],
    });
    let client = IsolatedPluginClient::new(
        IsolatedPluginClientOptions {
            message_timeout: Duration::from_millis(100),
            ..fake.worker()
        },
        IsolatedPluginClientHooks::default(),
    );
    client.load(None).await.unwrap();

    assert_eq!(
        client_error(create_nodes(&client).await).to_string(),
        "my-plugin timed out after 10 minutes during createNodes. As a last resort, you can set NX_PLUGIN_NO_TIMEOUTS=true to bypass this timeout."
    );
}

/// A frame no socket buffer holds.
async fn create_many_nodes(
    client: &IsolatedPluginClient,
) -> Result<Option<CreateNodesResults>, Failure> {
    client
        .create_nodes(
            vec!["x".repeat(32 * 1024 * 1024)],
            CreateNodesContext::default(),
            false,
        )
        .await
}

fn answers_a_hook_with(out: fn() -> Out) -> impl Fn(&Value) -> Vec<Out> + Send + Sync {
    move |request| match request["type"].as_str().unwrap() {
        "load" => loads(json!({ "createNodesPattern": "**/x" }))(request),
        _ => vec![out()],
    }
}

#[tokio::test]
async fn a_request_the_worker_does_not_read_times_out_and_frees_the_next() {
    let fake = Fake::new(answers_a_hook_with(|| Out::StopReading));
    let client = IsolatedPluginClient::new(
        IsolatedPluginClientOptions {
            message_timeout: Duration::from_millis(300),
            ..fake.worker()
        },
        IsolatedPluginClientHooks::default(),
    );
    client.load(None).await.unwrap();

    let calls = async {
        tokio::join!(
            create_nodes(&client),
            create_many_nodes(&client),
            create_nodes(&client)
        )
    };
    let (read, unread, queued) = tokio::time::timeout(Duration::from_secs(10), calls)
        .await
        .expect("every call should settle");
    for result in [read, unread, queued] {
        assert!(matches!(
            client_error(result),
            IsolatedPluginClientError::Timeout(_)
        ));
    }
    assert!(!client.alive(), "its stream ends in part of a frame");
}

#[tokio::test]
async fn a_worker_that_dies_while_it_is_written_to_says_how_it_exited() {
    let fake = Fake::new(answers_a_hook_with(|| Out::HangUp));
    let client = IsolatedPluginClient::new(
        fake.options(UNTIL_SOCKET_REMOVED),
        IsolatedPluginClientHooks::default(),
    );
    client.load(None).await.unwrap();

    let exit = async {
        tokio::time::sleep(Duration::from_millis(200)).await;
        std::fs::remove_file(&fake.socket_path).unwrap();
    };
    let (first, second, queued, ()) = tokio::join!(
        create_nodes(&client),
        create_many_nodes(&client),
        create_nodes(&client),
        exit
    );
    for result in [first, second, queued] {
        assert_eq!(
            client_error(result).to_string(),
            "Plugin worker \"my-plugin\" exited unexpectedly (exit code 0)."
        );
    }
}

#[tokio::test]
async fn a_worker_runs_in_a_session_of_its_own() {
    let fake = Fake::new(loads(json!({ "createNodesPattern": "**/x" })));
    let client = fake.client();
    client.load(None).await.unwrap();

    let pid = nix::unistd::Pid::from_raw(client.pid().unwrap() as i32);
    assert_eq!(nix::unistd::getsid(Some(pid)), Ok(pid));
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
    let (mut hooks, output) = stdout();
    hooks.on_log = Some({
        let logs = logs.clone();
        Arc::new(move |level, message| logs.lock().unwrap().push((level, message)))
    });
    let client = IsolatedPluginClient::new(fake.options("echo hello; sleep 10"), hooks);
    client.load(None).await.unwrap();

    assert_eq!(
        *logs.lock().unwrap(),
        [(EmitLogLevel::Warn, "careful".to_string())]
    );
    read_out(&output, "hello\n").await;
}

#[tokio::test]
async fn env_reaches_only_a_running_worker() {
    let fake = Fake::new(loads(json!({ "createNodesPattern": "**/x" })));
    let client = fake.client();
    client.load(None).await.unwrap();

    let env = HashMap::from([("A".to_string(), "1".to_string())]);
    client.set_worker_env(env.clone()).await.unwrap();
    client.shutdown();
    client.set_worker_env(env).await.unwrap();
    assert_eq!(fake.types(), ["load", "setWorkerEnv"]);
    assert_eq!(
        fake.requests()[1]["payload"],
        json!({ "A": "1", "NX_NATIVE_EXPERIMENT": "true", "NX_USE_BINARY_SERIALIZER": "true" })
    );
}

#[tokio::test]
async fn env_set_during_a_restart_reaches_the_worker_before_a_later_hook() {
    let fake = Fake::new(loads(json!({ "createNodesPattern": "**/x" })));
    let client = fake.client();
    client.load(None).await.unwrap();
    client.shutdown();

    let env = HashMap::from([("A".to_string(), "1".to_string())]);
    let update = client.set_worker_env(env);
    let context = CreateNodesContext {
        workspace_root: "/repo".into(),
        ..Default::default()
    };
    let nodes = tokio::spawn(client.create_nodes(vec!["a".into()], context, false));
    // The later hook's task runs first and restarts the worker.
    let restarted = async {
        while !client.alive() {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    };
    tokio::time::timeout(Duration::from_secs(10), restarted)
        .await
        .expect("the worker was not restarted");
    past_grace().await;

    update.await.unwrap();
    nodes.await.unwrap().unwrap();
    assert_eq!(
        fake.types(),
        ["load", "load", "setWorkerEnv", "createNodes"]
    );
}

#[tokio::test]
async fn a_worker_starts_asking_for_message_pack() {
    let fake = Fake::new(loads(json!({ "createNodesPattern": "**/x" })));
    let (hooks, output) = stdout();
    let options = fake.options("echo $NX_NATIVE_EXPERIMENT $NX_USE_BINARY_SERIALIZER; sleep 10");
    options.launcher.set_env(HashMap::from([(
        "NX_USE_BINARY_SERIALIZER".into(),
        "false".into(),
    )]));
    let client = IsolatedPluginClient::new(options, hooks);
    client.load(None).await.unwrap();
    read_out(&output, "true true\n").await;
}

#[tokio::test]
async fn an_aborted_graph_phase_releases_the_worker() {
    let fake = Fake::new(loads(json!({
        "createNodesPattern": "**/x",
        "hasCreateDependencies": true,
    })));
    let client = fake.client();
    client.load(None).await.unwrap();
    create_nodes(&client).await.unwrap();
    assert!(client.alive());

    client.notify_phase_aborted(PluginPhase::Graph, PluginHook::CreateNodes);
    assert!(client.alive());
    past_grace().await;
    assert!(!client.alive());
}

#[tokio::test]
async fn a_hook_call_within_the_grace_period_keeps_the_worker() {
    let fake = Fake::new(loads(json!({ "createNodesPattern": "**/x" })));
    let client = fake.client();
    client.load(None).await.unwrap();

    create_nodes(&client).await.unwrap();
    tokio::time::sleep(GRACE / 2).await;
    create_nodes(&client).await.unwrap();
    tokio::time::sleep(GRACE / 2).await;
    assert!(client.alive());

    past_grace().await;
    assert!(!client.alive());
    assert_eq!(*fake.connections.lock().unwrap(), 1);
}

#[tokio::test]
async fn a_standalone_create_nodes_releases_the_worker_without_create_dependencies() {
    let fake = Fake::new(loads(json!({
        "createNodesPattern": "**/x",
        "hasCreateDependencies": true,
    })));
    let client = fake.client();
    client.load(None).await.unwrap();
    let context = CreateNodesContext {
        workspace_root: "/repo".into(),
        ..Default::default()
    };

    client
        .create_nodes(vec!["a/project.json".into()], context, true)
        .await
        .unwrap();
    past_grace().await;
    assert!(!client.alive());
}

#[tokio::test]
async fn a_graph_build_that_holds_its_session_keeps_the_worker() {
    let fake = Fake::new(loads(json!({
        "createNodesPattern": "**/x",
        "hasCreateDependencies": true,
    })));
    let client = fake.client();
    client.load(None).await.unwrap();

    create_nodes(&client).await.unwrap();
    past_grace().await;
    assert!(client.alive());
}

#[tokio::test]
async fn a_disposed_plugin_answers_then_stops_again() {
    let fake = Fake::new(loads(json!({
        "createNodesPattern": "**/x",
        "hasPostTasksExecution": true,
    })));
    let client = fake.client();
    client.load(None).await.unwrap();
    client.dispose();
    fake.disconnected(1).await;

    create_nodes(&client).await.unwrap().unwrap();
    assert!(!client.alive());
    fake.disconnected(2).await;
}

#[tokio::test]
async fn refuses_a_hook_the_plugin_did_not_register() {
    let fake = Fake::new(loads(json!({ "createNodesPattern": "**/x" })));
    let client = fake.client();
    client.load(None).await.unwrap();

    assert_eq!(
        client_error(post_tasks(&client).await).to_string(),
        "Hook \"postTasksExecution\" is not registered for this plugin. Registered phases: graph"
    );
}

/// Captures the worker's stdout.
fn stdout() -> (IsolatedPluginClientHooks, Arc<Mutex<Vec<u8>>>) {
    let output = Arc::new(Mutex::new(Vec::new()));
    let hooks = IsolatedPluginClientHooks {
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
    for _ in 0..6000 {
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
    options.launcher.args = vec![
        "-c".into(),
        "echo \"$0 $1\"; sleep 10".into(),
        "after".into(),
    ];
    options.launcher.socket_arg = 2;
    let resolved = Arc::new(Mutex::new(0));
    options.launcher.set_socket_path({
        let resolved = resolved.clone();
        let path = fake.socket_path.clone();
        Arc::new(move || {
            *resolved.lock().unwrap() += 1;
            Ok(path.clone())
        })
    });
    // The second worker has to stay up until its output is read.
    options.shutdown_grace = Duration::from_secs(600);
    let client = IsolatedPluginClient::new(options, hooks);
    client.load(None).await.unwrap();
    let line = format!("{} after\n", fake.socket_path.display());
    read_out(&output, &line).await;
    create_nodes(&client).await.unwrap();
    client.shutdown();

    create_nodes(&client).await.unwrap();
    assert_eq!(*resolved.lock().unwrap(), 2);
    read_out(&output, &line.repeat(2)).await;
}

#[tokio::test]
async fn a_respawned_worker_starts_with_the_latest_spawn_env() {
    let fake = Fake::new(loads(json!({ "createNodesPattern": "**/x" })));
    let (hooks, output) = stdout();
    let mut options = fake.options("echo \"A=$A\"; sleep 10");
    options
        .launcher
        .set_env(HashMap::from([("A".into(), "1".into())]));
    // The second worker has to stay up until its output is read.
    options.shutdown_grace = Duration::from_secs(600);
    let client = IsolatedPluginClient::new(options, hooks);
    client.load(None).await.unwrap();
    read_out(&output, "A=1\n").await;
    create_nodes(&client).await.unwrap();
    client.shutdown();

    client
        .set_worker_env(HashMap::from([("A".into(), "live".into())]))
        .await
        .unwrap();
    client.set_spawn_env(HashMap::from([("A".into(), "2".into())]));
    create_nodes(&client).await.unwrap();
    read_out(&output, "A=1\nA=2\n").await;
    assert_eq!(fake.types(), ["load", "createNodes", "load", "createNodes"]);
}

#[tokio::test]
async fn a_socket_path_that_cannot_be_had_fails_the_start() {
    let fake = Fake::new(|_| vec![]);
    let options = fake.worker();
    options
        .launcher
        .set_socket_path(Arc::new(|| Err("no room".into())));
    let client = IsolatedPluginClient::new(options, IsolatedPluginClientHooks::default());

    let error = client_error(client.load(None).await);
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
    let client = fake.client();
    client.load(None).await.unwrap();

    match create_nodes(&client).await {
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
    let client = fake.client();
    client.load(None).await.unwrap();

    let error = client_error(create_nodes(&client).await);
    assert!(
        error.to_string().starts_with(
            "Plugin worker \"my-plugin\" sent a createNodes result Nx could not read:"
        ),
        "{error}"
    );
}
