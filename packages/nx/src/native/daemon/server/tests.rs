use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use interprocess::local_socket::tokio::{Stream, prelude::*};
use interprocess::local_socket::{GenericFilePath, ToFsName};
use serde_json::{Value, json};
use tokio::io::AsyncWriteExt;

use crate::daemon::discovery::{process_id, server_process_json};
use crate::ipc::framing::{read_frame, write_frame};

use super::host::HostLauncher;
use super::host_protocol::{Frame, FrameKind};
use super::{DaemonArgs, serve};

struct Daemon {
    root: tempfile::TempDir,
    server: tokio::task::JoinHandle<i32>,
}

impl Daemon {
    fn data_dir(&self) -> PathBuf {
        self.root.path().join(".nx/workspace-data")
    }

    fn daemon_dir(&self) -> PathBuf {
        self.data_dir().join("d")
    }

    async fn connect(&self) -> Stream {
        let json = server_process_json(&self.daemon_dir());
        for _ in 0..500 {
            if let Ok(contents) = std::fs::read(&json) {
                let value: Value = serde_json::from_slice(&contents).unwrap();
                let path = value["socketPath"].as_str().unwrap().to_string();
                if let Ok(stream) =
                    Stream::connect(Path::new(&path).to_fs_name::<GenericFilePath>().unwrap()).await
                {
                    return stream;
                }
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("the daemon never listened");
    }
}

/// A fake JS host that answers every client message with `{"host": <type>}`,
/// and reports the env it received the same way.
fn echo_host() -> HostLauncher {
    HostLauncher::InProcess(Arc::new(|path: PathBuf| {
        tokio::spawn(async move {
            let stream = Stream::connect(path.to_fs_name::<GenericFilePath>().unwrap())
                .await
                .unwrap();
            let (mut reader, mut writer) = stream.split();
            let mut env = Value::Null;
            while let Ok(Some(payload)) = read_frame(&mut reader, None).await {
                let frame = Frame::decode(payload).unwrap();
                match frame.kind {
                    FrameKind::ClientData => {
                        let message = decode(&frame.body);
                        let out = host_reply(&json!({ "host": message["type"], "env": env }));
                        let data = Frame::new(FrameKind::ClientData, frame.connection, out);
                        write_frame(&mut writer, &data.encode()).await.unwrap();
                        if message["type"] == "PROCESS_IN_BACKGROUND" {
                            // Leaves, as a host does when a handler exits it.
                            let _ = writer.shutdown().await;
                            return;
                        }
                    }
                    FrameKind::Control => {
                        let control: crate::ipc::value::DaemonValue =
                            crate::ipc::framing::deserialize(&frame.body, None).unwrap();
                        let control = serde_json::to_value(&control).unwrap();
                        if control["type"] == "CLIENT_ENV" {
                            env = control["env"].clone();
                        }
                        // Exits on SHUTDOWN, as the real host does.
                        if control["type"] == "SHUTDOWN" {
                            return;
                        }
                    }
                    FrameKind::ClientEnd => {}
                }
            }
        });
    }))
}

async fn start_daemon() -> Daemon {
    start_daemon_with(echo_host()).await
}

async fn start_daemon_with(host: HostLauncher) -> Daemon {
    let root = tempfile::tempdir().unwrap();
    std::fs::write(root.path().join("nx.json"), "{}").unwrap();
    std::fs::create_dir_all(root.path().join("libs/a")).unwrap();
    std::fs::write(root.path().join("libs/a/index.ts"), "export {}").unwrap();
    std::fs::write(root.path().join("README.md"), "# ws").unwrap();
    let args = DaemonArgs {
        workspace_root: root.path().display().to_string(),
        workspace_data_directory: root.path().join(".nx/workspace-data"),
        db_directory: root.path().join(".nx/workspace-data"),
        cache_directory: None,
        nx_version: "0.0.0-test".into(),
        installed_nx_package_json: None,
        node: PathBuf::from("node"),
        node_args: vec![],
        js_host_script: PathBuf::from("unused"),
        relaunch: vec![],
        graph_in_rust: false,
    };
    let server = tokio::spawn(serve(args, host));
    Daemon { root, server }
}

fn encode(message: &Value) -> Vec<u8> {
    crate::ipc::message_pack::encode(message).unwrap()
}

/// Every reply is MessagePack; the assertions compare JSON values.
fn decode(bytes: &[u8]) -> Value {
    assert_eq!(bytes[0], crate::ipc::message_pack::MESSAGE_PACK_MARKER);
    let value: crate::ipc::value::DaemonValue =
        crate::ipc::framing::deserialize(bytes, None).unwrap();
    serde_json::to_value(&value).unwrap()
}

/// A host's reply to a client, which the daemon relays byte for byte.
fn host_reply(value: &Value) -> Vec<u8> {
    let body = encode(value);
    let mut out = format!("NX_MSG_{}:", body.len()).into_bytes();
    out.extend(body);
    out
}

async fn request(stream: &mut Stream, message: Value) -> Value {
    request_with_progress(stream, message).await.0
}

/// The reply, after the progress pushes a client waiting on the graph hears.
async fn request_with_progress(stream: &mut Stream, message: Value) -> (Value, Vec<Value>) {
    write_frame(stream, &encode(&message)).await.unwrap();
    let mut pushes = Vec::new();
    loop {
        let frame = read_frame(stream, None).await.unwrap().expect("a reply");
        let value = decode(&frame);
        match value["type"].as_str() {
            Some("UPDATE_PROGRESS_MESSAGE" | "EMIT_LOG") => pushes.push(value),
            _ => return (value, pushes),
        }
    }
}

/// Fails for a daemon that stopped. Its open connections can still answer, so
/// this checks the server task and a new connection.
async fn assert_still_running(daemon: &Daemon) {
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(!daemon.server.is_finished(), "the daemon stopped");
    let mut fresh = daemon.connect().await;
    assert_eq!(
        request(&mut fresh, json!({"type": "PING"})).await,
        json!(true)
    );
}

async fn stop(daemon: Daemon, stream: &mut Stream) {
    assert_eq!(
        request(stream, json!({"type": "FORCE_SHUTDOWN"})).await,
        json!({})
    );
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(10), daemon.server)
            .await
            .unwrap()
            .unwrap(),
        0
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn answers_workspace_requests_from_rust() {
    let daemon = start_daemon().await;
    let mut stream = daemon.connect().await;

    assert_eq!(
        request(&mut stream, json!({"type": "PING"})).await,
        json!(true)
    );
    assert_eq!(
        request(&mut stream, json!({"type": "GLOB", "globs": ["**/*.ts"]})).await,
        json!(["libs/a/index.ts"])
    );
    assert_eq!(
        request(
            &mut stream,
            json!({"type": "MULTI_GLOB", "globs": ["*.md", "**/*.ts"]})
        )
        .await,
        json!([["README.md"], ["libs/a/index.ts"]])
    );
    let hash = request(
        &mut stream,
        json!({"type": "HASH_GLOB", "globs": ["**/*.ts"]}),
    )
    .await;
    assert!(hash.as_str().is_some_and(|hash| !hash.is_empty()), "{hash}");
    let files = request(&mut stream, json!({"type": "GET_CONTEXT_FILE_DATA"})).await;
    let names: Vec<&str> = files
        .as_array()
        .unwrap()
        .iter()
        .map(|file| file["file"].as_str().unwrap())
        .collect();
    assert!(
        names.contains(&"README.md") && names.contains(&"libs/a/index.ts"),
        "{names:?}"
    );
    assert_eq!(
        request(
            &mut stream,
            json!({"type": "GET_FILES_IN_DIRECTORY", "dir": "libs/a"})
        )
        .await,
        json!(["libs/a/index.ts"])
    );
    let workspace_files = request(
        &mut stream,
        json!({"type": "GET_NX_WORKSPACE_FILES", "projectRootMap": {"libs/a": "a"}}),
    )
    .await;
    assert_eq!(
        workspace_files["projectFileMap"]["a"][0]["file"],
        "libs/a/index.ts"
    );

    stop(daemon, &mut stream).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn tracks_outputs_and_task_history() {
    let daemon = start_daemon().await;
    let mut stream = daemon.connect().await;

    std::fs::create_dir_all(daemon.root.path().join("dist")).unwrap();
    std::fs::write(daemon.root.path().join("dist/out.js"), "out").unwrap();
    let outputs = json!([{"outputs": ["dist"], "hash": "h1"}]);
    assert_eq!(
        request(
            &mut stream,
            json!({"type": "RECORD_OUTPUTS_HASH_BATCH", "data": outputs})
        )
        .await,
        json!({})
    );
    assert_eq!(
        request(
            &mut stream,
            json!({"type": "OUTPUTS_HASHES_MATCH_BATCH", "data": outputs})
        )
        .await,
        json!([true])
    );

    assert_eq!(
        request(
            &mut stream,
            json!({"type": "GET_FLAKY_TASKS", "hashes": ["h1"]})
        )
        .await,
        json!([])
    );
    assert_eq!(
        request(
            &mut stream,
            json!({"type": "GET_ESTIMATED_TASK_TIMINGS", "targets": [{"project": "a", "target": "build"}]})
        )
        .await,
        json!({})
    );

    stop(daemon, &mut stream).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_bad_request_gets_an_error_and_the_daemon_keeps_serving() {
    let daemon = start_daemon().await;
    let mut stream = daemon.connect().await;

    let unknown = request(&mut stream, json!({"type": "NOT_A_MESSAGE"})).await;
    assert_eq!(
        unknown["error"]["message"],
        "Unsupported message type 'NOT_A_MESSAGE'"
    );
    assert_eq!(unknown["projectGraph"], Value::Null);

    let bad_glob = request(&mut stream, json!({"type": "GLOB", "globs": ["[unclosed"]})).await;
    assert!(bad_glob["error"]["message"].is_string(), "{bad_glob}");

    let foreign = request(
        &mut stream,
        json!({"type": "PING", "workspaceRoot": "/somewhere/else"}),
    )
    .await;
    assert!(
        foreign["error"]["message"]
            .as_str()
            .unwrap()
            .contains("received a message from a different workspace"),
        "{foreign}"
    );

    assert_still_running(&daemon).await;
    stop(daemon, &mut stream).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn forwards_js_requests_and_the_clients_env_to_the_host() {
    let daemon = start_daemon().await;
    let mut stream = daemon.connect().await;

    // The env arrives on a message Rust answers, and still reaches the host.
    assert_eq!(
        request(
            &mut stream,
            json!({"type": "PING", "env": {"NX_TEST_VAR": "1"}})
        )
        .await,
        json!(true)
    );
    for kind in [
        "REQUEST_PROJECT_GRAPH",
        "GET_SYNC_GENERATOR_CHANGES",
        "PRE_TASKS_EXECUTION",
        "POST_TASKS_EXECUTION",
    ] {
        assert_eq!(
            request(&mut stream, json!({"type": kind})).await,
            json!({"host": kind, "env": {"NX_TEST_VAR": "1"}})
        );
    }

    stop(daemon, &mut stream).await;
}

/// A fake JS host that answers one message, then on SHUTDOWN takes a while to
/// clean up and records that it finished before it leaves.
fn slow_to_stop_host(
    cleaned: Arc<std::sync::atomic::AtomicBool>,
    left: Arc<std::sync::Mutex<Vec<&'static str>>>,
    process_file: Arc<std::sync::Mutex<Option<PathBuf>>>,
) -> HostLauncher {
    HostLauncher::InProcess(Arc::new(move |path: PathBuf| {
        let cleaned = Arc::clone(&cleaned);
        let left = Arc::clone(&left);
        let process_file = process_file.lock().unwrap().clone();
        tokio::spawn(async move {
            // The daemon socket sits beside the host channel.
            let daemon_socket = path.with_file_name("d.sock");
            let stream = Stream::connect(path.to_fs_name::<GenericFilePath>().unwrap())
                .await
                .unwrap();
            let (mut reader, mut writer) = stream.split();
            while let Ok(Some(payload)) = read_frame(&mut reader, None).await {
                let frame = Frame::decode(payload).unwrap();
                match frame.kind {
                    FrameKind::ClientData => {
                        let out = host_reply(&json!({ "host": true }));
                        let data = Frame::new(FrameKind::ClientData, frame.connection, out);
                        write_frame(&mut writer, &data.encode()).await.unwrap();
                    }
                    FrameKind::Control => {
                        let control: crate::ipc::value::DaemonValue =
                            crate::ipc::framing::deserialize(&frame.body, None).unwrap();
                        if serde_json::to_value(&control).unwrap()["type"] == "SHUTDOWN" {
                            tokio::time::sleep(Duration::from_millis(100)).await;
                            {
                                let mut still_there = left.lock().unwrap();
                                if daemon_socket.exists() {
                                    still_there.push("socket");
                                }
                                if process_file.as_ref().is_some_and(|file| file.exists()) {
                                    still_there.push("process file");
                                }
                            }
                            tokio::time::sleep(Duration::from_millis(200)).await;
                            cleaned.store(true, std::sync::atomic::Ordering::SeqCst);
                            return;
                        }
                    }
                    FrameKind::ClientEnd => {}
                }
            }
        });
    }))
}

#[tokio::test(flavor = "multi_thread")]
async fn a_stopping_daemon_waits_for_its_host_to_clean_up() {
    let cleaned = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let left = Arc::new(std::sync::Mutex::new(Vec::new()));
    let process_file = Arc::new(std::sync::Mutex::new(None));
    let daemon = start_daemon_with(slow_to_stop_host(
        Arc::clone(&cleaned),
        Arc::clone(&left),
        Arc::clone(&process_file),
    ))
    .await;
    let daemon_dir = daemon.daemon_dir();
    // The host starts on the first JS request, after this is set.
    *process_file.lock().unwrap() = Some(server_process_json(&daemon_dir));
    let mut stream = daemon.connect().await;
    assert_eq!(
        request(&mut stream, json!({"type": "REQUEST_PROJECT_GRAPH"})).await,
        json!({"host": true})
    );

    stop(daemon, &mut stream).await;

    assert!(cleaned.load(std::sync::atomic::Ordering::SeqCst));
    // Closed to new clients before the host is waited on.
    assert_eq!(*left.lock().unwrap(), Vec::<&str>::new());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_host_that_exits_closes_its_clients_and_a_new_one_starts() {
    let daemon = start_daemon().await;
    let mut first = daemon.connect().await;
    let mut bystander = daemon.connect().await;

    assert_eq!(
        request(
            &mut first,
            json!({"type": "PROCESS_IN_BACKGROUND", "requirePath": "x"})
        )
        .await["host"],
        "PROCESS_IN_BACKGROUND"
    );
    // The host left, so the client that reached it is disconnected.
    let closed = tokio::time::timeout(Duration::from_secs(5), read_frame(&mut first, None))
        .await
        .unwrap();
    assert!(matches!(closed, Ok(None) | Err(_)), "{closed:?}");

    // A client that never reached it is unaffected, and a new host serves it.
    assert_eq!(
        request(&mut bystander, json!({"type": "PING"})).await,
        json!(true)
    );
    assert_eq!(
        request(&mut bystander, json!({"type": "REQUEST_PROJECT_GRAPH"})).await["host"],
        "REQUEST_PROJECT_GRAPH"
    );

    stop(daemon, &mut bystander).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_malformed_frame_gets_an_error_and_a_closed_connection() {
    let daemon = start_daemon().await;
    let mut stream = daemon.connect().await;

    stream.write_all(b"GARBAGE").await.unwrap();
    let reply = read_frame(&mut stream, None).await.unwrap().unwrap();
    let reply = decode(&reply);
    assert!(reply["error"]["message"].is_string(), "{reply}");
    assert!(matches!(
        read_frame(&mut stream, None).await,
        Ok(None) | Err(_)
    ));

    let mut stream = daemon.connect().await;
    stop(daemon, &mut stream).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn writes_its_process_file_and_removes_it_on_shutdown() {
    let daemon = start_daemon().await;
    let mut stream = daemon.connect().await;

    let contents: Value =
        serde_json::from_slice(&std::fs::read(server_process_json(&daemon.daemon_dir())).unwrap())
            .unwrap();
    assert_eq!(contents["processId"], std::process::id());
    assert_eq!(contents["nxVersion"], "0.0.0-test");
    assert_eq!(contents["nativeExperiment"], true);

    // One open connection, the one asking: the daemon stops.
    assert_eq!(
        request(&mut stream, json!({"type": "REQUEST_SHUTDOWN"})).await,
        json!({})
    );
    let daemon_dir = daemon.daemon_dir();
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(10), daemon.server)
            .await
            .unwrap()
            .unwrap(),
        0
    );
    assert_eq!(process_id(&daemon_dir), None);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_shutdown_request_waits_for_other_connections() {
    let daemon = start_daemon().await;
    let mut asking = daemon.connect().await;
    let mut other = daemon.connect().await;
    assert_eq!(
        request(&mut other, json!({"type": "PING"})).await,
        json!(true)
    );

    assert_eq!(
        request(&mut asking, json!({"type": "REQUEST_SHUTDOWN"})).await,
        json!({})
    );
    assert_still_running(&daemon).await;

    stop(daemon, &mut other).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn refuses_a_json_message_in_message_pack() {
    let daemon = start_daemon().await;
    let mut stream = daemon.connect().await;

    let message = json!({"type": "GLOB", "globs": ["*.md"]}).to_string();
    write_frame(&mut stream, message.as_bytes()).await.unwrap();
    let reply = read_frame(&mut stream, None).await.unwrap().unwrap();
    assert_eq!(reply[0], crate::ipc::message_pack::MESSAGE_PACK_MARKER);
    let reply = decode(&reply);
    assert!(
        reply["error"]["message"]
            .as_str()
            .unwrap()
            .contains("only MessagePack"),
        "{reply}"
    );
    assert_eq!(
        request(&mut stream, json!({"type": "GLOB", "globs": ["*.md"]})).await,
        json!(["README.md"])
    );

    stop(daemon, &mut stream).await;
}

#[test]
fn only_requests_that_read_the_graph_wait_for_the_watch_to_settle() {
    for kind in [
        "REQUEST_PROJECT_GRAPH",
        "HASH_TASKS",
        "HASH_TASKS_SETTLED",
        "HASH_TASKS_UPFRONT",
        "SELECT_AFFECTED_TASKS",
        "GET_SYNC_GENERATOR_CHANGES",
        "CLEAR_CACHED_SYNC_GENERATOR_CHANGES",
        "GET_REGISTERED_SYNC_GENERATORS",
    ] {
        assert!(super::state::settles_before(kind), "{kind}");
    }
    for kind in [
        "PRE_TASKS_EXECUTION",
        "POST_TASKS_EXECUTION",
        "SHOULD_RUN_POST_TASKS_EXECUTION",
        "PROCESS_IN_BACKGROUND",
        "GET_CONFIGURE_AI_AGENTS_STATUS",
        "GET_NX_CONSOLE_STATUS",
        "REGISTER_FILE_WATCHER",
        "REGISTER_PROJECT_GRAPH_LISTENER",
    ] {
        assert!(!super::state::settles_before(kind), "{kind}");
    }
}

/// A fake JS host for a daemon that builds the graph: answers the engine's
/// calls for a workspace with no hosted plugins, and records the project
/// names in each graph revision it is sent. A client env that differs from
/// the last makes the graph stale.
fn graph_host(root: String, revisions: Arc<std::sync::Mutex<Vec<Vec<String>>>>) -> HostLauncher {
    // GRAPH_ERROR fails once, as when the host falls over mid-call.
    let graph_errors = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    HostLauncher::InProcess(Arc::new(move |path: PathBuf| {
        let root = root.clone();
        let revisions = Arc::clone(&revisions);
        let graph_errors = Arc::clone(&graph_errors);
        tokio::spawn(async move {
            let stream = Stream::connect(path.to_fs_name::<GenericFilePath>().unwrap())
                .await
                .unwrap();
            let (mut reader, mut writer) = stream.split();
            while let Ok(Some(payload)) = read_frame(&mut reader, None).await {
                let frame = Frame::decode(payload).unwrap();
                if frame.kind != FrameKind::Control {
                    continue;
                }
                let control: crate::ipc::value::DaemonValue =
                    crate::ipc::framing::deserialize(&frame.body, None).unwrap();
                let control = serde_json::to_value(&control).unwrap();
                match control["type"].as_str() {
                    Some("GRAPH_REVISION") => {
                        let mut names: Vec<String> = control["projectGraph"]["nodes"]
                            .as_object()
                            .map(|nodes| nodes.keys().cloned().collect())
                            .unwrap_or_default();
                        names.sort();
                        revisions.lock().unwrap().push(names);
                    }
                    Some("CLIENT_ENV") => {
                        // Slow enough that a request not waiting gets ahead.
                        tokio::time::sleep(Duration::from_millis(100)).await;
                        let stale = encode(&json!({"type": "INVALIDATE_GRAPH"}));
                        let frame = Frame::new(FrameKind::Control, 0, stale);
                        write_frame(&mut writer, &frame.encode()).await.unwrap();
                    }
                    Some("CALL") => {
                        let value = match control["method"].as_str() {
                            Some("READ_GRAPH_INPUTS") => json!({
                                "nxJson": {},
                                "defaultPlugins": [],
                                "workspaceRoot": root,
                                "cacheInputs": {
                                    "nxVersion": "0.0.0",
                                    "packageJsonDeps": {},
                                    "pathMappings": {},
                                    "typescriptResolvable": false,
                                    "catalogsHash": "",
                                },
                                "lockFiles": [],
                                "packageJson": {
                                    "positivePatterns": [],
                                    "negativePatterns": [],
                                    "inferAllPackageJsons": false,
                                    "runCommandPrefix": "npm run ",
                                    "runCommandSuffix": "",
                                    "nxJsResolvable": false,
                                },
                            }),
                            Some("RESOLVE_PLUGINS") => json!([]),
                            Some("HASHER_INPUTS") => json!({
                                "nxJson": {},
                                "tsConfig": "{}",
                                "paths": {},
                                "rootTsConfigPath": null,
                                "executorProjects": {},
                            }),
                            _ => json!({}),
                        };
                        let answer = match control["method"].as_str() {
                            Some("GRAPH_ERROR")
                                if graph_errors
                                    .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
                                    == 0 =>
                            {
                                json!({"type": "REPLY", "id": control["id"], "error": "the host fell over"})
                            }
                            Some("GRAPH_ERROR") => json!({
                                "type": "REPLY",
                                "id": control["id"],
                                "value": {"message": "two projects are named a"},
                            }),
                            _ => json!({"type": "REPLY", "id": control["id"], "value": value}),
                        };
                        let reply = crate::ipc::message_pack::encode(&answer).unwrap();
                        let frame = Frame::new(FrameKind::Control, 0, reply);
                        write_frame(&mut writer, &frame.encode()).await.unwrap();
                    }
                    _ => {}
                }
            }
        });
    }))
}

/// A daemon that builds the graph, with `graph_host` answering its calls.
fn start_graph_daemon(
    root: tempfile::TempDir,
    revisions: Arc<std::sync::Mutex<Vec<Vec<String>>>>,
) -> Daemon {
    let workspace_root = root.path().display().to_string();
    let args = DaemonArgs {
        workspace_root: workspace_root.clone(),
        workspace_data_directory: root.path().join(".nx/workspace-data"),
        db_directory: root.path().join("shared-workspace-data"),
        cache_directory: None,
        nx_version: "0.0.0-test".into(),
        installed_nx_package_json: None,
        node: PathBuf::from("node"),
        node_args: vec![],
        js_host_script: PathBuf::from("unused"),
        relaunch: vec![],
        graph_in_rust: true,
    };
    let host = graph_host(workspace_root, revisions);
    let server = tokio::spawn(serve(args, host));
    Daemon { root, server }
}

#[tokio::test(flavor = "multi_thread")]
async fn builds_and_serves_the_graph_in_rust() {
    let root = tempfile::tempdir().unwrap();
    std::fs::write(root.path().join("nx.json"), "{}").unwrap();
    std::fs::create_dir_all(root.path().join("libs/a")).unwrap();
    std::fs::write(root.path().join("libs/a/project.json"), r#"{"name": "a"}"#).unwrap();
    let revisions = Arc::new(std::sync::Mutex::new(Vec::new()));
    let daemon = start_graph_daemon(root, Arc::clone(&revisions));
    let mut stream = daemon.connect().await;
    let mut listener = daemon.connect().await;

    let reply = request(&mut stream, json!({"type": "REQUEST_PROJECT_GRAPH"})).await;
    assert_eq!(reply["error"], Value::Null, "{reply}");
    assert_eq!(
        reply["projectGraph"]["nodes"]["a"]["data"]["root"],
        "libs/a"
    );
    assert!(daemon.data_dir().join("project-graph.json").exists());
    assert_eq!(
        revisions.lock().unwrap().last().unwrap(),
        &vec!["a".to_string()]
    );

    // A listener hears the next revision without asking.
    write_frame(
        &mut listener,
        &encode(&json!({"type": "REGISTER_PROJECT_GRAPH_LISTENER"})),
    )
    .await
    .unwrap();
    tokio::time::sleep(Duration::from_millis(50)).await;
    std::fs::create_dir_all(daemon.root.path().join("libs/b")).unwrap();
    std::fs::write(
        daemon.root.path().join("libs/b/project.json"),
        r#"{"name": "b"}"#,
    )
    .unwrap();
    let pushed = tokio::time::timeout(Duration::from_secs(10), read_frame(&mut listener, None))
        .await
        .expect("the listener was told about the new graph")
        .unwrap()
        .unwrap();
    let pushed = decode(&pushed);
    assert!(pushed["projectGraph"]["nodes"]["b"].is_object(), "{pushed}");
    assert_eq!(
        revisions.lock().unwrap().last().unwrap(),
        &vec!["a".to_string(), "b".to_string()]
    );

    stop(daemon, &mut stream).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_changed_client_env_is_applied_before_the_graph_is_served() {
    let root = tempfile::tempdir().unwrap();
    std::fs::write(root.path().join("nx.json"), "{}").unwrap();
    let revisions = Arc::new(std::sync::Mutex::new(Vec::new()));
    let daemon = start_graph_daemon(root, Arc::clone(&revisions));
    let graph = async |env: Option<&str>| {
        let mut stream = daemon.connect().await;
        let mut message = json!({"type": "REQUEST_PROJECT_GRAPH"});
        if let Some(value) = env {
            message["env"] = json!({"PROBE_VAR": value});
        }
        let reply = request(&mut stream, message).await;
        assert_eq!(reply["error"], Value::Null, "{reply}");
        // The host records a revision it was sent before this reply.
        tokio::time::sleep(Duration::from_millis(20)).await;
        revisions.lock().unwrap().len()
    };

    let first = graph(None).await;
    assert_eq!(graph(Some("one")).await, first + 1, "a new env");
    assert_eq!(graph(Some("one")).await, first + 1, "the same env");
    assert_eq!(graph(Some("two")).await, first + 2, "another env");

    let mut stream = daemon.connect().await;
    stop(daemon, &mut stream).await;
}

fn hash_request(kind: &str, root: &str, overrides: Value) -> Value {
    let task = json!({
        "id": "a:build",
        "target": {"project": "a", "target": "build"},
        "overrides": overrides,
        "outputs": [],
        "cache": true,
    });
    json!({
        "type": kind,
        "runnerOptions": {},
        "taskEnvs": {"envs": [{}], "envIndexByTask": {"a:build": 0}},
        "tasks": [task],
        "taskGraph": {
            "roots": ["a:build"],
            "tasks": {"a:build": task},
            "dependencies": {"a:build": []},
            "continuousDependencies": {"a:build": []},
        },
        "cwd": root,
        "collectInputs": true,
    })
}

#[tokio::test(flavor = "multi_thread")]
async fn hashes_tasks_in_rust() {
    let root = tempfile::tempdir().unwrap();
    std::fs::write(root.path().join("nx.json"), "{}").unwrap();
    std::fs::create_dir_all(root.path().join("libs/a")).unwrap();
    std::fs::write(
        root.path().join("libs/a/project.json"),
        r#"{"name": "a", "targets": {"build": {"command": "echo"}}}"#,
    )
    .unwrap();
    std::fs::write(root.path().join("libs/a/index.ts"), "export {}").unwrap();
    let workspace_root = root.path().display().to_string();
    let daemon = start_graph_daemon(root, Default::default());
    let mut stream = daemon.connect().await;

    let overrides = json!({"z": 1, "a": "x", "__overrides_unparsed__": ["--z=1"]});
    let hashes = request(
        &mut stream,
        hash_request("HASH_TASKS", &workspace_root, overrides.clone()),
    )
    .await;
    let hash = &hashes[0];
    // Overrides hash sorted by key, without the unparsed copy.
    let command = crate::hasher::hash_array(vec![
        Some("a".into()),
        Some("build".into()),
        Some(String::new()),
        Some(r#"{"a":"x","z":1}"#.into()),
    ]);
    assert_eq!(hash["details"]["command"], command, "{hashes}");
    assert!(
        hash["details"]["nodes"]["a:ProjectConfiguration"].is_string(),
        "{hashes}"
    );
    assert!(
        hash["inputs"]["files"]
            .as_array()
            .unwrap()
            .contains(&json!("libs/a/index.ts")),
        "{hashes}"
    );

    let upfront = request(
        &mut stream,
        hash_request("HASH_TASKS_UPFRONT", &workspace_root, overrides.clone()),
    )
    .await;
    assert_eq!(upfront["a:build"]["value"], hash["value"], "{upfront}");

    let mut with_unknown = hash_request("HASH_TASKS_SETTLED", &workspace_root, overrides);
    let unknown = json!({
        "id": "gone:build",
        "target": {"project": "gone", "target": "build"},
        "overrides": {},
        "outputs": [],
        "cache": true,
    });
    with_unknown["taskEnvs"]["envIndexByTask"]["gone:build"] = json!(0);
    with_unknown["tasks"] = json!([unknown, with_unknown["tasks"][0]]);
    with_unknown["taskGraph"]["tasks"]["gone:build"] = unknown;
    with_unknown["taskGraph"]["dependencies"]["gone:build"] = json!([]);
    with_unknown["taskGraph"]["continuousDependencies"]["gone:build"] = json!([]);
    let settled = request(&mut stream, with_unknown).await;
    assert!(settled[0]["error"].is_string(), "{settled}");
    assert_eq!(settled[1], *hash, "{settled}");

    let changed = request(
        &mut stream,
        hash_request("HASH_TASKS", &workspace_root, json!({"z": 2, "a": "x"})),
    )
    .await;
    assert_ne!(changed[0]["value"], hash["value"]);

    stop(daemon, &mut stream).await;
}

/// The fake host never answers a forwarded request, so this fails when one is.
async fn ask(stream: &mut Stream, message: Value) -> Value {
    tokio::time::timeout(Duration::from_secs(10), request(stream, message))
        .await
        .expect("the daemon answered without its JS host")
}

#[tokio::test(flavor = "multi_thread")]
async fn answers_plugin_requests_from_the_plugins_the_graph_loaded() {
    let root = tempfile::tempdir().unwrap();
    std::fs::write(root.path().join("nx.json"), "{}").unwrap();
    let daemon = start_graph_daemon(root, Default::default());
    let mut stream = daemon.connect().await;
    // The plugins a run's hooks use are the ones its graph request loaded.
    ask(&mut stream, json!({"type": "REQUEST_PROJECT_GRAPH"})).await;

    let capabilities = ask(&mut stream, json!({"type": "GET_PLUGIN_CAPABILITIES"})).await;
    let patterns: Vec<&str> = capabilities
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|c| c["createNodesPattern"].as_str())
        .collect();
    assert!(
        patterns.contains(&"{project.json,**/project.json}"),
        "{capabilities}"
    );
    assert_eq!(
        ask(
            &mut stream,
            json!({"type": "SHOULD_RUN_POST_TASKS_EXECUTION"})
        )
        .await,
        json!(false)
    );
    let context = json!({
        "id": "run",
        "workspaceRoot": "/ws",
        "nxJsonConfiguration": {},
        "argv": [],
    });
    assert_eq!(
        ask(
            &mut stream,
            json!({"type": "PRE_TASKS_EXECUTION", "context": context})
        )
        .await,
        json!([])
    );

    // Task history goes to the database the client also writes.
    ask(
        &mut stream,
        json!({"type": "GET_FLAKY_TASKS", "hashes": []}),
    )
    .await;
    let databases = |dir: PathBuf| {
        std::fs::read_dir(dir).map_or(0, |entries| {
            entries
                .filter_map(Result::ok)
                .filter(|e| e.path().extension().is_some_and(|x| x == "db"))
                .count()
        })
    };
    assert_eq!(
        databases(daemon.root.path().join("shared-workspace-data")),
        1
    );
    assert_eq!(databases(daemon.data_dir()), 0);

    stop(daemon, &mut stream).await;
}

async fn next_push(watcher: &mut Stream) -> Value {
    let frame = tokio::time::timeout(Duration::from_secs(10), read_frame(watcher, None))
        .await
        .expect("the watcher was told")
        .unwrap()
        .unwrap();
    decode(&frame)
}

#[tokio::test(flavor = "multi_thread")]
async fn watches_files_for_nx_watch_in_rust() {
    let root = tempfile::tempdir().unwrap();
    std::fs::write(root.path().join("nx.json"), "{}").unwrap();
    for (name, project) in [
        ("a", r#"{"name": "a", "implicitDependencies": ["b"]}"#),
        ("b", r#"{"name": "b"}"#),
        ("c", r#"{"name": "c"}"#),
    ] {
        std::fs::create_dir_all(root.path().join("libs").join(name)).unwrap();
        std::fs::write(
            root.path().join(format!("libs/{name}/project.json")),
            project,
        )
        .unwrap();
    }
    let daemon = start_graph_daemon(root, Default::default());
    let mut stream = daemon.connect().await;
    ask(&mut stream, json!({"type": "REQUEST_PROJECT_GRAPH"})).await;

    let mut rejected = daemon.connect().await;
    let reply = ask(
        &mut rejected,
        json!({
            "type": "REGISTER_FILE_WATCHER",
            "registrationId": "bad",
            "config": {"watchProjects": "all", "includeFiles": ["!*.ts"]},
        }),
    )
    .await;
    assert_eq!(reply["type"], "FILE_WATCHER_REGISTRATION_FAILED", "{reply}");

    let mut watcher = daemon.connect().await;
    let reply = ask(
        &mut watcher,
        json!({
            "type": "REGISTER_FILE_WATCHER",
            "registrationId": "w",
            "config": {
                "watchProjects": ["a"],
                "includeDependencies": true,
                "includeFiles": ["**/*.ts"],
            },
        }),
    )
    .await;
    assert_eq!(
        reply,
        json!({"type": "FILE_WATCHER_REGISTERED", "registrationId": "w"})
    );

    // A dependency of a watched project counts; an unwatched project does not.
    std::fs::create_dir_all(daemon.root.path().join("libs/c/src")).unwrap();
    std::fs::write(daemon.root.path().join("libs/c/src/x.ts"), "").unwrap();
    std::fs::create_dir_all(daemon.root.path().join("libs/b/src")).unwrap();
    std::fs::write(daemon.root.path().join("libs/b/src/x.ts"), "").unwrap();
    let push = next_push(&mut watcher).await;
    assert_eq!(push["changedProjects"], json!(["b"]), "{push}");
    assert_eq!(
        push["changedFiles"],
        json!([{"path": "libs/b/src/x.ts", "type": "create"}])
    );

    // A batch the filter drops entirely is reported once.
    std::fs::write(daemon.root.path().join("libs/a/README.md"), "").unwrap();
    let push = next_push(&mut watcher).await;
    assert_eq!(push["type"], "EMIT_LOG", "{push}");
    assert_eq!(push["level"], "warn");

    stop(daemon, &mut stream).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn rebuilds_a_deleted_graph_cache_and_reports_progress() {
    let root = tempfile::tempdir().unwrap();
    std::fs::write(root.path().join("nx.json"), "{}").unwrap();
    std::fs::create_dir_all(root.path().join("libs/a")).unwrap();
    std::fs::write(root.path().join("libs/a/project.json"), r#"{"name": "a"}"#).unwrap();
    let revisions = Arc::new(std::sync::Mutex::new(Vec::new()));
    let daemon = start_graph_daemon(root, Arc::clone(&revisions));
    let mut stream = daemon.connect().await;
    ask(&mut stream, json!({"type": "REQUEST_PROJECT_GRAPH"})).await;
    let cache = daemon.data_dir().join("project-graph.json");
    assert!(cache.exists());
    let built = revisions.lock().unwrap().len();

    std::fs::remove_file(&cache).unwrap();
    let (reply, progress) = tokio::time::timeout(
        Duration::from_secs(10),
        request_with_progress(&mut stream, json!({"type": "REQUEST_PROJECT_GRAPH"})),
    )
    .await
    .expect("the graph was rebuilt");
    assert_eq!(
        reply["projectGraph"]["nodes"]["a"]["data"]["root"],
        "libs/a"
    );
    assert!(cache.exists(), "the cache was written again");
    assert!(
        revisions.lock().unwrap().len() > built,
        "a new revision was built"
    );
    assert!(
        progress
            .iter()
            .any(|push| push["type"] == "UPDATE_PROGRESS_MESSAGE"
                && push["message"]
                    .as_str()
                    .is_some_and(|m| m.starts_with("Creating project graph nodes"))),
        "{progress:?}"
    );

    stop(daemon, &mut stream).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_call_to_a_host_that_already_exited_fails_at_once() {
    let root = tempfile::tempdir().unwrap();
    let data = root.path().join(".nx/workspace-data");
    let args = DaemonArgs {
        workspace_root: root.path().display().to_string(),
        workspace_data_directory: data.clone(),
        db_directory: data.clone(),
        cache_directory: None,
        nx_version: "0.0.0-test".into(),
        installed_nx_package_json: None,
        node: PathBuf::from("node"),
        node_args: vec![],
        js_host_script: PathBuf::from("unused"),
        relaunch: vec![],
        graph_in_rust: false,
    };
    let context = crate::workspace::context::WorkspaceContext::new(
        args.workspace_root.clone(),
        data.display().to_string(),
        None,
        None,
    )
    .unwrap();
    let state = super::state::State::new(
        super::ServerOptions {
            workspace_data_directory: data.clone(),
            daemon_dir: data.join("d"),
            socket_path: data.join("d.sock"),
            args,
        },
        context,
        graph_host(String::new(), Default::default()),
    );

    // Host generation 1 is not running, as after it exited between
    // `ensure_host` and the call being recorded.
    assert!(state.register_call(1).is_err());
    assert_eq!(state.pending_calls(), 0);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_host_failure_while_reporting_graph_errors_is_not_repeated() {
    let root = tempfile::tempdir().unwrap();
    std::fs::write(root.path().join("nx.json"), "{}").unwrap();
    for dir in ["libs/a", "libs/b"] {
        std::fs::create_dir_all(root.path().join(dir)).unwrap();
        std::fs::write(
            root.path().join(dir).join("project.json"),
            r#"{"name": "a"}"#,
        )
        .unwrap();
    }
    let daemon = start_graph_daemon(root, Default::default());
    let mut stream = daemon.connect().await;

    // The failure lands on whichever serve asks first: the eager one after
    // the build, or this request. Either way the next request asks again.
    ask(&mut stream, json!({"type": "REQUEST_PROJECT_GRAPH"})).await;
    let second = ask(&mut stream, json!({"type": "REQUEST_PROJECT_GRAPH"})).await;
    assert_eq!(
        second["error"]["message"], "two projects are named a",
        "{second}"
    );

    stop(daemon, &mut stream).await;
}

/// A fake JS host whose `AI_AGENTS_STATUS` names one non-configured agent
/// per call so far, so each recomputation shows.
fn agents_host() -> HostLauncher {
    let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    HostLauncher::InProcess(Arc::new(move |path: PathBuf| {
        let calls = Arc::clone(&calls);
        tokio::spawn(async move {
            let stream = Stream::connect(path.to_fs_name::<GenericFilePath>().unwrap())
                .await
                .unwrap();
            let (mut reader, mut writer) = stream.split();
            while let Ok(Some(payload)) = read_frame(&mut reader, None).await {
                let frame = Frame::decode(payload).unwrap();
                if frame.kind != FrameKind::Control {
                    continue;
                }
                let control: crate::ipc::value::DaemonValue =
                    crate::ipc::framing::deserialize(&frame.body, None).unwrap();
                let control = serde_json::to_value(&control).unwrap();
                if control["type"] != "CALL" || control["method"] != "AI_AGENTS_STATUS" {
                    continue;
                }
                let count = calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
                let agents: Vec<Value> = (0..count)
                    .map(|i| json!({"name": format!("agent{i}"), "displayName": "Agent"}))
                    .collect();
                let answer = json!({
                    "type": "REPLY",
                    "id": control["id"],
                    "value": {
                        "fullyConfiguredAgents": [],
                        "outdatedAgents": [],
                        "partiallyConfiguredAgents": [],
                        "nonConfiguredAgents": agents,
                    },
                });
                let reply = crate::ipc::message_pack::encode(&answer).unwrap();
                let frame = Frame::new(FrameKind::Control, 0, reply);
                write_frame(&mut writer, &frame.encode()).await.unwrap();
            }
        });
    }))
}

/// The number of non-configured agents in the status, polling until the
/// background computation lands.
async fn computed_agents(stream: &mut Stream) -> usize {
    for _ in 0..500 {
        let status = ask(stream, json!({"type": "GET_CONFIGURE_AI_AGENTS_STATUS"})).await;
        let count = status["nonConfiguredAgents"].as_array().unwrap().len();
        if count > 0 {
            return count;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("the agent status was never computed");
}

#[tokio::test(flavor = "multi_thread")]
async fn caches_the_ai_agent_status_until_a_reset() {
    let daemon = start_daemon_with(agents_host()).await;
    let mut stream = daemon.connect().await;

    let first = ask(
        &mut stream,
        json!({"type": "GET_CONFIGURE_AI_AGENTS_STATUS"}),
    )
    .await;
    assert_eq!(
        first,
        json!({
            "fullyConfiguredAgents": [],
            "outdatedAgents": [],
            "partiallyConfiguredAgents": [],
            "nonConfiguredAgents": [],
        })
    );
    assert_eq!(computed_agents(&mut stream).await, 1);
    assert_eq!(computed_agents(&mut stream).await, 1);

    assert_eq!(
        ask(
            &mut stream,
            json!({"type": "RESET_CONFIGURE_AI_AGENTS_STATUS"})
        )
        .await,
        json!({"success": true})
    );
    assert_eq!(computed_agents(&mut stream).await, 2);

    stop(daemon, &mut stream).await;
}
