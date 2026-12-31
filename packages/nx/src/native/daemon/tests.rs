//! The TS client's request, lifecycle and subscription cases, against a fake
//! daemon on a real socket.

use serde_json::{Value, json};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::Duration;
use tempfile::TempDir;

use super::client::{DaemonClient, DaemonClientHooks, DaemonClientOptions};
use super::error::{ConnectFailure, DaemonClientError};
use super::launcher::DaemonLauncher;
use super::messages::{DaemonErrorCode, DaemonRequest, EmitLogLevel};
use super::subscription::{SubscriptionCallback, SubscriptionEvent};
use crate::native::ipc::framing::DEFAULT_MAX_MESSAGE_SIZE;
use crate::native::ipc::value::DaemonValue;

const NX_VERSION: &str = "23.0.0";

type Script = Box<dyn FnOnce(&mut UnixStream) + Send>;

struct Fake {
    _temp: TempDir,
    root: PathBuf,
    daemon_dir: PathBuf,
    socket_path: PathBuf,
}

impl Fake {
    fn new() -> Self {
        let temp = TempDir::new().unwrap();
        let root = temp.path().join("workspace");
        let daemon_dir = temp.path().join("d");
        let socket_dir = temp.path().join("s");
        for dir in [&root, &daemon_dir, &socket_dir] {
            std::fs::create_dir(dir).unwrap();
        }
        std::fs::set_permissions(&socket_dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        Self {
            socket_path: socket_dir.join("d.sock"),
            _temp: temp,
            root,
            daemon_dir,
        }
    }

    fn record(&self, version: &str, pid: u32) {
        std::fs::write(
            self.daemon_dir.join("server-process.json"),
            json!({
                "processId": pid,
                "socketPath": self.socket_path,
                "nxVersion": version,
                "nativeExperiment": false,
            })
            .to_string(),
        )
        .unwrap();
    }

    /// Records a daemon and serves one script per accepted connection.
    fn serve(&self, scripts: Vec<Script>) -> JoinHandle<()> {
        self.record(NX_VERSION, 1);
        let _ = std::fs::remove_file(&self.socket_path);
        let listener = UnixListener::bind(&self.socket_path).unwrap();
        std::thread::spawn(move || {
            for script in scripts {
                let (mut stream, _) = listener.accept().unwrap();
                script(&mut stream);
            }
        })
    }

    fn options(&self) -> DaemonClientOptions {
        DaemonClientOptions {
            workspace_root: self.root.to_string_lossy().into_owned(),
            daemon_dir: self.daemon_dir.clone(),
            nx_version: NX_VERSION.into(),
            is_plugin_worker: false,
            native_experiment: false,
            max_message_size: Some(DEFAULT_MAX_MESSAGE_SIZE),
            launcher: None,
        }
    }

    fn client(&self) -> DaemonClient {
        quick(DaemonClient::new(
            self.options(),
            DaemonClientHooks::default(),
        ))
    }
}

/// Polls for a fraction of a second instead of 60 seconds.
fn quick(mut client: DaemonClient) -> DaemonClient {
    Arc::get_mut(&mut client.inner)
        .unwrap()
        .server_poll_attempts = 20;
    client
}

/// Joins a fake-daemon thread without blocking the runtime the client's
/// reader and reconnect tasks run on.
async fn join(server: JoinHandle<()>) {
    tokio::task::spawn_blocking(move || server.join().unwrap())
        .await
        .unwrap();
}

fn watch(config: Value) -> super::messages::FileWatcherConfig {
    serde_json::from_value(config).unwrap()
}

/// The native client writes MessagePack, and the daemon answers in it.
fn read_request(stream: &mut UnixStream) -> Value {
    let request: crate::native::ipc::value::DaemonValue =
        crate::native::ipc::message_pack::deserialize(&read_payload(stream), None).unwrap();
    serde_json::to_value(request).unwrap()
}

fn read_payload(stream: &mut UnixStream) -> Vec<u8> {
    let mut header = Vec::new();
    let mut byte = [0u8; 1];
    while byte[0] != b':' {
        stream.read_exact(&mut byte).unwrap();
        header.push(byte[0]);
    }
    let length: usize = String::from_utf8(header).unwrap()["NX_MSG_".len()..]
        .trim_end_matches(':')
        .parse()
        .unwrap();
    let mut payload = vec![0u8; length];
    stream.read_exact(&mut payload).unwrap();
    payload
}

fn write_frame(stream: &mut UnixStream, payload: &[u8]) {
    stream
        .write_all(format!("NX_MSG_{}:", payload.len()).as_bytes())
        .unwrap();
    stream.write_all(payload).unwrap();
}

/// A data event's MessagePack as a JSON value.
fn decoded(data: &[u8]) -> Value {
    let value: crate::native::ipc::value::DaemonValue =
        crate::native::ipc::message_pack::deserialize(data, None).unwrap();
    serde_json::to_value(value).unwrap()
}

fn respond(stream: &mut UnixStream, value: Value) {
    write_frame(
        stream,
        &crate::native::ipc::message_pack::encode(&value).unwrap(),
    );
}

fn glob(globs: &[&str]) -> DaemonRequest {
    DaemonRequest::Glob {
        globs: globs.iter().map(|g| g.to_string()).collect(),
        exclude: None,
    }
}

fn received() -> (Arc<Mutex<Vec<Value>>>, impl Fn(Value) + Clone) {
    let log = Arc::new(Mutex::new(Vec::new()));
    let sink = log.clone();
    (log, move |value| sink.lock().unwrap().push(value))
}

#[tokio::test]
async fn stamps_the_workspace_root_and_reflects_the_env_on_the_first_message_only() {
    let fake = Fake::new();
    let (requests, record) = received();
    let server = fake.serve(vec![Box::new(move |s| {
        for _ in 0..2 {
            record(read_request(s));
            respond(s, json!(["a"]));
        }
    })]);
    let options = fake.options();
    let hooks = DaemonClientHooks {
        client_env: Some(HashMap::from([("PATH".to_string(), "/bin".to_string())])),
        ..Default::default()
    };
    let client = DaemonClient::new(options, hooks);

    for _ in 0..2 {
        let files: Vec<String> = client.request(glob(&["*"]), None).await.unwrap();
        assert_eq!(files, vec!["a"]);
    }

    join(server).await;
    let requests = requests.lock().unwrap();
    assert_eq!(requests[0]["workspaceRoot"], json!(fake.root));
    assert_eq!(requests[0]["env"], json!({ "PATH": "/bin" }));
    assert_eq!(requests[1]["workspaceRoot"], json!(fake.root));
    assert!(requests[1].get("env").is_none());
}

#[tokio::test]
async fn a_plugin_worker_never_reflects_its_env() {
    let fake = Fake::new();
    let (requests, record) = received();
    let server = fake.serve(vec![Box::new(move |s| {
        record(read_request(s));
        respond(s, json!([]));
    })]);
    let mut options = fake.options();
    options.is_plugin_worker = true;

    let hooks = DaemonClientHooks {
        client_env: Some(HashMap::new()),
        ..Default::default()
    };
    let _: Vec<String> = DaemonClient::new(options, hooks)
        .request(glob(&["*"]), None)
        .await
        .unwrap();

    join(server).await;
    assert!(requests.lock().unwrap()[0].get("env").is_none());
}

#[tokio::test]
async fn routes_progress_to_the_request_and_logs_to_the_client() {
    let fake = Fake::new();
    let server = fake.serve(vec![Box::new(|s| {
        read_request(s);
        respond(
            s,
            json!({ "type": "UPDATE_PROGRESS_MESSAGE", "message": "Hashing" }),
        );
        respond(
            s,
            json!({ "type": "EMIT_LOG", "level": "warn", "message": "Slow" }),
        );
        respond(s, json!(["done"]));
    })]);
    let logs = Arc::new(Mutex::new(Vec::new()));
    let sink = logs.clone();
    let options = fake.options();
    let progress = Arc::new(Mutex::new(Vec::new()));
    let progress_sink = progress.clone();

    let hooks = DaemonClientHooks {
        on_log: Some(Arc::new(move |level, message| {
            sink.lock().unwrap().push((level, message))
        })),
        ..Default::default()
    };
    let files: Vec<String> = DaemonClient::new(options, hooks)
        .request(
            glob(&["*"]),
            Some(Box::new(move |m| progress_sink.lock().unwrap().push(m))),
        )
        .await
        .unwrap();

    join(server).await;
    assert_eq!(files, vec!["done"]);
    assert_eq!(*progress.lock().unwrap(), vec!["Hashing"]);
    assert_eq!(
        *logs.lock().unwrap(),
        vec![(EmitLogLevel::Warn, "Slow".to_string())]
    );
}

#[tokio::test]
async fn returns_the_daemon_error_and_keeps_the_connection() {
    let fake = Fake::new();
    let server = fake.serve(vec![Box::new(|s| {
        read_request(s);
        respond(
            s,
            json!({ "error": { "message": "Workspace root mismatch" }, "projectGraph": null, "sourceMaps": null }),
        );
        read_request(s);
        respond(s, json!({ "error": null, "projectGraph": {} }));
    })]);
    let client = fake.client();

    let error = client
        .request::<Value>(glob(&["*"]), None)
        .await
        .unwrap_err();
    let graph: Value = client
        .request(DaemonRequest::RequestProjectGraph, None)
        .await
        .unwrap();

    join(server).await;
    assert!(
        matches!(error, DaemonClientError::Daemon(ref e) if e.contains("Workspace root mismatch"))
    );
    assert_eq!(error.to_string(), "Workspace root mismatch");
    assert_eq!(graph["projectGraph"], json!({}));
}

#[tokio::test]
async fn queues_concurrent_requests_one_at_a_time() {
    let fake = Fake::new();
    let pipelined = Arc::new(AtomicUsize::new(0));
    let seen = pipelined.clone();
    let server = fake.serve(vec![Box::new(move |s| {
        for _ in 0..3 {
            let request = read_request(s);
            // A client that pipelined would have the next request's bytes
            // waiting here before this one is answered.
            std::thread::sleep(Duration::from_millis(30));
            s.set_nonblocking(true).unwrap();
            let mut byte = [0u8; 1];
            if matches!(s.read(&mut byte), Ok(n) if n > 0) {
                seen.fetch_add(1, Ordering::SeqCst);
            }
            s.set_nonblocking(false).unwrap();
            respond(s, json!([request["globs"][0]]));
        }
    })]);
    let client = fake.client();

    let sends = ["a", "b", "c"].map(|g| {
        let client = client.clone();
        tokio::spawn(async move {
            let files: Vec<String> = client.request(glob(&[g]), None).await.unwrap();
            (g, files)
        })
    });
    for send in sends {
        let (glob, files) = send.await.unwrap();
        assert_eq!(files, vec![glob]);
    }

    join(server).await;
    assert_eq!(pipelined.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn routes_progress_to_the_in_flight_request_not_one_queued_behind_it() {
    let fake = Fake::new();
    let server = fake.serve(vec![Box::new(|s| {
        read_request(s);
        std::thread::sleep(Duration::from_millis(50));
        respond(
            s,
            json!({ "type": "UPDATE_PROGRESS_MESSAGE", "message": "first" }),
        );
        respond(s, json!(["a"]));
        read_request(s);
        respond(s, json!(["b"]));
    })]);
    let client = fake.client();
    let progress = |sink: Arc<Mutex<Vec<String>>>| -> super::client::ProgressHandler {
        Box::new(move |m| sink.lock().unwrap().push(m))
    };
    let (first, second) = (
        Arc::new(Mutex::new(Vec::new())),
        Arc::new(Mutex::new(Vec::new())),
    );

    let a = {
        let (client, sink) = (client.clone(), first.clone());
        tokio::spawn(async move {
            client
                .request::<Vec<String>>(glob(&["a"]), Some(progress(sink)))
                .await
        })
    };
    tokio::time::sleep(Duration::from_millis(10)).await;
    let b = {
        let (client, sink) = (client.clone(), second.clone());
        tokio::spawn(async move {
            client
                .request::<Vec<String>>(glob(&["b"]), Some(progress(sink)))
                .await
        })
    };
    a.await.unwrap().unwrap();
    b.await.unwrap().unwrap();

    join(server).await;
    assert_eq!(*first.lock().unwrap(), vec!["first"]);
    assert!(second.lock().unwrap().is_empty());
}

#[tokio::test]
async fn does_not_wedge_concurrent_callers_when_the_first_connect_fails() {
    let fake = Fake::new();
    let client = fake.client();

    let calls = [glob(&["a"]), glob(&["b"])].map(|request| {
        let client = client.clone();
        tokio::spawn(async move { client.request::<Value>(request, None).await })
    });
    for call in calls {
        let result = tokio::time::timeout(Duration::from_secs(5), call)
            .await
            .expect("a caller was left waiting");
        assert!(matches!(
            result.unwrap(),
            Err(DaemonClientError::StartFailed { .. })
        ));
    }
}

#[tokio::test]
async fn reads_a_response_split_across_writes() {
    let fake = Fake::new();
    let server = fake.serve(vec![Box::new(|s| {
        read_request(s);
        let payload = crate::native::ipc::message_pack::encode(&json!(["split"])).unwrap();
        let mut frame = format!("NX_MSG_{}:", payload.len()).into_bytes();
        frame.extend_from_slice(&payload);
        for byte in frame {
            s.write_all(&[byte]).unwrap();
            s.flush().unwrap();
        }
    })]);

    let files: Vec<String> = fake.client().request(glob(&["*"]), None).await.unwrap();

    join(server).await;
    assert_eq!(files, vec!["split"]);
}

#[tokio::test]
async fn a_framing_failure_fails_the_request_and_the_next_one_redials() {
    let fake = Fake::new();
    let server = fake.serve(vec![
        Box::new(|s| {
            read_request(s);
            s.write_all(b"garbage").unwrap();
        }),
        Box::new(|s| {
            read_request(s);
            respond(s, json!(["after"]));
        }),
    ]);
    let client = fake.client();

    let error = client
        .request::<Value>(glob(&["*"]), None)
        .await
        .unwrap_err();
    let files: Vec<String> = client.request(glob(&["*"]), None).await.unwrap();

    join(server).await;
    assert!(matches!(error, DaemonClientError::Framing(_)));
    assert_eq!(files, vec!["after"]);
}

/// A launcher that runs `script` in `sh`, using only shell builtins.
fn launcher(fake: &Fake, script: &str) -> DaemonLauncher {
    DaemonLauncher {
        program: "/bin/sh".into(),
        args: vec!["-c".into(), script.into()],
        cwd: fake.root.clone(),
        log_file: fake.daemon_dir.join("daemon.log"),
    }
}

/// A launcher that leaves `marker` behind when it runs.
fn marking_launcher(fake: &Fake) -> (DaemonLauncher, PathBuf) {
    let marker = fake.daemon_dir.join("launched");
    (
        launcher(fake, &format!(": > '{}'", marker.display())),
        marker,
    )
}

/// Brings a "daemon" up once `marker` shows the launcher ran, then serves
/// `script` on its first connection.
fn daemon_after_launch(fake: &Fake, marker: PathBuf, script: Script) -> JoinHandle<()> {
    let socket_path = fake.socket_path.clone();
    let daemon_dir = fake.daemon_dir.clone();
    std::thread::spawn(move || {
        for _ in 0..500 {
            if marker.exists() {
                break;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        if !marker.exists() {
            return;
        }
        let _ = std::fs::remove_file(&socket_path);
        let listener = UnixListener::bind(&socket_path).unwrap();
        std::fs::write(
            daemon_dir.join("server-process.json"),
            json!({
                "processId": 1,
                "socketPath": socket_path,
                "nxVersion": NX_VERSION,
                "nativeExperiment": false,
            })
            .to_string(),
        )
        .unwrap();
        let (mut s, _) = listener.accept().unwrap();
        script(&mut s);
    })
}

#[tokio::test]
async fn starts_a_new_daemon_when_the_last_one_exited_while_idle() {
    let fake = Fake::new();
    let daemon_dir = fake.daemon_dir.clone();
    let server = fake.serve(vec![Box::new(move |s| {
        read_request(s);
        respond(s, json!(["first"]));
        std::fs::remove_file(daemon_dir.join("server-process.json")).unwrap();
    })]);
    let (launcher, marker) = marking_launcher(&fake);
    let restarted = daemon_after_launch(
        &fake,
        marker,
        Box::new(|s| {
            read_request(s);
            respond(s, json!(["second"]));
        }),
    );
    let mut options = fake.options();
    options.launcher = Some(launcher);
    let client = quick(DaemonClient::new(options, DaemonClientHooks::default()));

    let first: Vec<String> = client.request(glob(&["*"]), None).await.unwrap();
    join(server).await;
    let second: Vec<String> = client.request(glob(&["*"]), None).await.unwrap();
    join(restarted).await;

    assert_eq!(
        (first, second),
        (vec!["first".to_string()], vec!["second".to_string()])
    );
}

#[tokio::test]
async fn waits_for_the_daemon_that_replaces_one_restarting_under_a_request() {
    let fake = Fake::new();
    let daemon_dir = fake.daemon_dir.clone();
    let server = fake.serve(vec![Box::new(move |s| {
        read_request(s);
        // A restarting daemon removes its process file before its
        // replacement writes one.
        std::fs::remove_file(daemon_dir.join("server-process.json")).unwrap();
    })]);
    let replaced = fake.daemon_dir.join("replaced");
    let replace = replaced.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(50));
        std::fs::write(replace, "").unwrap();
    });
    let (requests, record) = received();
    let replacement = daemon_after_launch(
        &fake,
        replaced,
        Box::new(move |s| {
            record(read_request(s));
            respond(s, json!(["replayed"]));
        }),
    );
    let (launcher, launched) = marking_launcher(&fake);
    let mut options = fake.options();
    options.launcher = Some(launcher);

    let files: Vec<String> = quick(DaemonClient::new(options, DaemonClientHooks::default()))
        .request(glob(&["x"]), None)
        .await
        .unwrap();

    join(server).await;
    join(replacement).await;
    assert_eq!(files, vec!["replayed"]);
    assert_eq!(requests.lock().unwrap()[0]["globs"], json!(["x"]));
    assert!(!launched.exists(), "the client started a second daemon");
}

#[tokio::test]
async fn fails_a_response_it_cannot_read_instead_of_waiting() {
    let fake = Fake::new();
    let server = fake.serve(vec![Box::new(|s| {
        read_request(s);
        write_frame(s, &[0xff, 0x0f, 0x22]);
        std::thread::sleep(Duration::from_millis(100));
    })]);

    let error = fake
        .client()
        .request::<Value>(glob(&["*"]), None)
        .await
        .unwrap_err();

    join(server).await;
    assert!(
        matches!(error, DaemonClientError::Deserialize { .. }),
        "{error}"
    );
}

#[tokio::test]
async fn replays_the_in_flight_request_when_the_daemon_drops_the_connection() {
    let fake = Fake::new();
    let (requests, record) = received();
    let again = record.clone();
    let server = fake.serve(vec![
        Box::new(move |s| record(read_request(s))),
        Box::new(move |s| {
            again(read_request(s));
            respond(s, json!(["replayed"]));
        }),
    ]);

    let files: Vec<String> = fake.client().request(glob(&["x"]), None).await.unwrap();

    join(server).await;
    assert_eq!(files, vec!["replayed"]);
    let requests = requests.lock().unwrap();
    assert_eq!(requests[0]["globs"], requests[1]["globs"]);
}

#[tokio::test]
async fn a_plugin_worker_that_loses_its_daemon_fails_now_and_later() {
    let fake = Fake::new();
    let server = fake.serve(vec![Box::new(|s| {
        read_request(s);
    })]);
    let mut options = fake.options();
    options.is_plugin_worker = true;
    let client = DaemonClient::new(options, DaemonClientHooks::default());

    let first = client
        .request::<Value>(glob(&["*"]), None)
        .await
        .unwrap_err();
    join(server).await;
    let reachable = fake.serve(vec![]);
    let second = client
        .request::<Value>(glob(&["*"]), None)
        .await
        .unwrap_err();

    for error in [first, second] {
        assert!(
            matches!(error, DaemonClientError::PluginConnectionLost),
            "{error}"
        );
    }
    drop(reachable);
}

#[tokio::test]
async fn a_plugin_worker_never_starts_a_daemon() {
    let fake = Fake::new();
    let (launcher, marker) = marking_launcher(&fake);
    let mut options = fake.options();
    options.is_plugin_worker = true;
    options.launcher = Some(launcher);

    let error = DaemonClient::new(options, DaemonClientHooks::default())
        .request::<Value>(glob(&["*"]), None)
        .await
        .unwrap_err();

    assert!(matches!(error, DaemonClientError::PluginWorkerCannotStart));
    assert!(!marker.exists());
}

#[tokio::test]
async fn starts_a_daemon_with_the_spawn_env_and_waits_for_it() {
    let fake = Fake::new();
    let (requests, record) = received();
    // The marker's path reaches the launcher only through the spawn env.
    let marker = fake.daemon_dir.join("launched");
    let launcher = launcher(&fake, r#": > "$NX_TEST_MARKER""#);
    let spawn_env = HashMap::from([(
        "NX_TEST_MARKER".to_string(),
        marker.to_string_lossy().into_owned(),
    )]);
    let daemon = daemon_after_launch(
        &fake,
        marker,
        Box::new(move |s| {
            record(read_request(s));
            respond(s, json!(["started"]));
        }),
    );
    let mut options = fake.options();
    options.launcher = Some(launcher);
    let connected = Arc::new(Mutex::new(Vec::new()));
    let sink = connected.clone();

    let hooks = DaemonClientHooks {
        spawn_env: Some(spawn_env),
        on_connected: Some(Arc::new(move |pid| sink.lock().unwrap().push(pid))),
        ..Default::default()
    };
    let files: Vec<String> = DaemonClient::new(options, hooks)
        .request(glob(&["*"]), None)
        .await
        .unwrap();

    join(daemon).await;
    assert_eq!(files, vec!["started"]);
    assert_eq!(requests.lock().unwrap().len(), 1);
    let connected = connected.lock().unwrap();
    assert_eq!(connected.len(), 1);
    assert!(connected[0].is_some());
}

#[tokio::test]
async fn reports_a_daemon_that_exits_refused_its_bind() {
    let fake = Fake::new();
    let mut options = fake.options();
    options.launcher = Some(launcher(&fake, "exit 78"));

    let error = quick(DaemonClient::new(options, DaemonClientHooks::default()))
        .request::<Value>(glob(&["*"]), None)
        .await
        .unwrap_err();

    assert!(
        matches!(error, DaemonClientError::StartFailed { refused_bind: true }),
        "{error}"
    );
}

#[tokio::test]
async fn a_version_change_while_reconnecting_fails_the_request() {
    let fake = Fake::new();
    let daemon_dir = fake.daemon_dir.clone();
    let socket_path = fake.socket_path.clone();
    let server = fake.serve(vec![Box::new(move |s| {
        read_request(s);
        std::fs::write(
            daemon_dir.join("server-process.json"),
            json!({ "socketPath": socket_path, "nxVersion": "99.0.0", "nativeExperiment": false })
                .to_string(),
        )
        .unwrap();
    })]);

    let error = fake
        .client()
        .request::<Value>(glob(&["*"]), None)
        .await
        .unwrap_err();

    join(server).await;
    assert!(
        matches!(error, DaemonClientError::VersionMismatch),
        "{error}"
    );
}

#[tokio::test]
async fn a_mode_change_while_reconnecting_fails_with_a_mode_mismatch() {
    let fake = Fake::new();
    let daemon_dir = fake.daemon_dir.clone();
    let socket_path = fake.socket_path.clone();
    let server = fake.serve(vec![Box::new(move |s| {
        read_request(s);
        std::fs::write(
            daemon_dir.join("server-process.json"),
            json!({ "socketPath": socket_path, "nxVersion": NX_VERSION, "nativeExperiment": true })
                .to_string(),
        )
        .unwrap();
    })]);

    let error = fake
        .client()
        .request::<Value>(glob(&["*"]), None)
        .await
        .unwrap_err();

    join(server).await;
    assert!(matches!(error, DaemonClientError::ModeMismatch), "{error}");
}

#[tokio::test]
async fn is_server_available_answers_and_refuses_another_version() {
    let fake = Fake::new();
    let client = fake.client();
    assert!(!client.is_server_available().await.unwrap());

    let server = fake.serve(vec![Box::new(|_| {})]);
    assert!(client.is_server_available().await.unwrap());
    join(server).await;

    fake.record("99.0.0", 1);
    assert!(matches!(
        client.is_server_available().await,
        Err(DaemonClientError::VersionMismatch)
    ));

    let mut options = fake.options();
    options.native_experiment = true;
    fake.record(NX_VERSION, 1);
    assert!(matches!(
        quick(DaemonClient::new(options, DaemonClientHooks::default()))
            .is_server_available()
            .await,
        Err(DaemonClientError::ModeMismatch)
    ));
}

#[tokio::test]
async fn stop_terminates_the_recorded_daemon() {
    let fake = Fake::new();
    let mut sleeper = std::process::Command::new("/bin/sleep")
        .arg("30")
        .spawn()
        .unwrap();
    fake.record(NX_VERSION, sleeper.id());

    fake.client().stop().unwrap();

    let status = sleeper.wait().unwrap();
    assert!(!status.success());
}

type EventLog = Arc<Mutex<Vec<SubscriptionEvent>>>;

fn events() -> (EventLog, SubscriptionCallback) {
    let log = Arc::new(Mutex::new(Vec::new()));
    let sink = log.clone();
    (log, Arc::new(move |event| sink.lock().unwrap().push(event)))
}

async fn wait_for(log: &EventLog, count: usize) {
    for _ in 0..200 {
        if log.lock().unwrap().len() >= count {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("expected {count} events, got {:?}", log.lock().unwrap());
}

fn ack(s: &mut UnixStream) -> Value {
    let request = read_request(s);
    respond(
        s,
        json!({ "type": "FILE_WATCHER_REGISTERED", "registrationId": request["registrationId"] }),
    );
    request
}

#[tokio::test]
async fn a_file_watcher_is_registered_and_sorts_what_the_watch_socket_carries() {
    let fake = Fake::new();
    let (requests, record) = received();
    let server = fake.serve(vec![Box::new(move |s| {
        record(ack(s));
        respond(
            s,
            json!({ "type": "EMIT_LOG", "level": "log", "message": "dropped" }),
        );
        respond(s, json!({ "changedProjects": ["app"], "changedFiles": [] }));
        respond(s, json!({ "error": { "message": "handler failed" } }));
        respond(s, json!({ "watcherError": "watcher died" }));
        std::thread::sleep(Duration::from_millis(200));
    })]);
    let logs = Arc::new(Mutex::new(Vec::new()));
    let sink = logs.clone();
    let options = fake.options();
    let hooks = DaemonClientHooks {
        on_log: Some(Arc::new(move |_, m| sink.lock().unwrap().push(m))),
        ..Default::default()
    };
    let client = DaemonClient::new(options, hooks);
    let (log, callback) = events();

    let handle = client
        .watch_files(watch(json!({ "watchProjects": "all" })), callback)
        .await
        .unwrap();
    wait_for(&log, 3).await;

    let events = log.lock().unwrap().clone();
    assert!(
        matches!(&events[0], SubscriptionEvent::Data(d) if decoded(d)["changedProjects"] == json!(["app"]))
    );
    assert!(
        matches!(&events[1], SubscriptionEvent::Error { message, .. } if message == "handler failed")
    );
    assert_eq!(
        events[2],
        SubscriptionEvent::WatcherFailed("watcher died".into())
    );
    assert_eq!(*logs.lock().unwrap(), vec!["dropped"]);
    let request = requests.lock().unwrap()[0].clone();
    assert_eq!(request["type"], "REGISTER_FILE_WATCHER");
    assert_eq!(request["config"], json!({ "watchProjects": "all" }));
    assert_eq!(request["workspaceRoot"], json!(fake.root));
    handle.unsubscribe();
    join(server).await;
}

#[tokio::test]
async fn a_refused_file_watcher_registration_fails() {
    let fake = Fake::new();
    let server = fake.serve(vec![Box::new(|s| {
        let request = read_request(s);
        respond(
            s,
            json!({ "type": "FILE_WATCHER_REGISTRATION_FAILED", "registrationId": request["registrationId"], "message": "no graph" }),
        );
    })]);
    let (_, callback) = events();

    let error = fake
        .client()
        .watch_files(watch(json!({ "watchProjects": ["app"] })), callback)
        .await
        .err()
        .unwrap();

    join(server).await;
    assert!(matches!(error, DaemonClientError::RegistrationFailed(ref m) if m == "no graph"));
}

#[tokio::test]
async fn a_dropped_watch_socket_reconnects_and_registers_every_config_again() {
    let fake = Fake::new();
    let (requests, record) = received();
    let again = record.clone();
    let server = fake.serve(vec![
        Box::new(move |s| record(ack(s))),
        Box::new(move |s| {
            again(read_request(s));
            respond(s, json!({ "changedProjects": [], "changedFiles": [] }));
            std::thread::sleep(Duration::from_millis(200));
        }),
    ]);
    let (log, callback) = events();
    let client = fake.client();

    let handle = client
        .watch_files(watch(json!({ "watchProjects": "all" })), callback)
        .await
        .unwrap();
    wait_for(&log, 3).await;

    let events = log.lock().unwrap().clone();
    assert_eq!(events[0], SubscriptionEvent::Reconnecting);
    assert_eq!(events[1], SubscriptionEvent::Reconnected);
    assert!(matches!(events[2], SubscriptionEvent::Data(_)));
    let requests = requests.lock().unwrap().clone();
    assert_eq!(requests[1]["config"], json!({ "watchProjects": "all" }));
    assert!(requests[1].get("registrationId").is_none());
    handle.unsubscribe();
    join(server).await;
}

#[tokio::test]
async fn repeated_framing_failures_close_the_watch_channel() {
    let fake = Fake::new();
    let garbage = || -> Script {
        Box::new(|s| {
            read_request(s);
            s.write_all(b"garbage").unwrap();
        })
    };
    let server = fake.serve(vec![
        Box::new(|s| {
            ack(s);
            s.write_all(b"garbage").unwrap();
        }),
        garbage(),
        garbage(),
    ]);
    let (log, callback) = events();
    let client = fake.client();

    let _handle = client
        .watch_files(watch(json!({ "watchProjects": "all" })), callback)
        .await
        .unwrap();
    join(server).await;
    for _ in 0..200 {
        if log.lock().unwrap().contains(&SubscriptionEvent::Closed) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }

    let events = log.lock().unwrap().clone();
    assert_eq!(
        Arc::strong_count(&log),
        1,
        "a closed channel releases its subscribers"
    );
    let framing = events
        .iter()
        .filter(|e| matches!(e, SubscriptionEvent::Error { code, .. } if *code == DaemonErrorCode::DaemonFraming))
        .count();
    assert_eq!(framing, 3);
    assert_eq!(events.last(), Some(&SubscriptionEvent::Closed));
}

#[tokio::test]
async fn the_last_unsubscribe_closes_the_channel() {
    let fake = Fake::new();
    let closed = Arc::new(Mutex::new(false));
    let saw_close = closed.clone();
    let server = fake.serve(vec![Box::new(move |s| {
        read_request(s);
        let mut buf = [0u8; 1];
        *saw_close.lock().unwrap() = s.read(&mut buf).unwrap() == 0;
    })]);
    let (_, callback) = events();
    let client = fake.client();

    let handle = client
        .register_project_graph_listener(callback)
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(50)).await;
    handle.unsubscribe();

    join(server).await;
    assert!(*closed.lock().unwrap());
}

#[tokio::test]
async fn a_project_graph_listener_receives_recomputed_graphs() {
    let fake = Fake::new();
    let (requests, record) = received();
    let server = fake.serve(vec![Box::new(move |s| {
        record(read_request(s));
        respond(
            s,
            json!({ "projectGraph": { "nodes": {} }, "sourceMaps": {}, "error": null }),
        );
        std::thread::sleep(Duration::from_millis(100));
    })]);
    let (log, callback) = events();
    let client = fake.client();

    let handle = client
        .register_project_graph_listener(callback)
        .await
        .unwrap();
    wait_for(&log, 1).await;

    assert_eq!(
        requests.lock().unwrap()[0]["type"],
        "REGISTER_PROJECT_GRAPH_LISTENER"
    );
    assert!(matches!(
        &log.lock().unwrap()[0],
        SubscriptionEvent::Data(_)
    ));
    handle.unsubscribe();
    join(server).await;
}

#[tokio::test]
async fn a_refused_registration_leaves_the_other_watchers_registered() {
    let fake = Fake::new();
    let server = fake.serve(vec![Box::new(|s| {
        ack(s);
        let refused = read_request(s);
        respond(
            s,
            json!({ "type": "FILE_WATCHER_REGISTRATION_FAILED", "registrationId": refused["registrationId"], "message": "no graph" }),
        );
        respond(s, json!({ "changedProjects": ["app"], "changedFiles": [] }));
        std::thread::sleep(Duration::from_millis(200));
    })]);
    let client = fake.client();
    let (log, callback) = events();
    let (_, refused_callback) = events();

    let kept = client
        .watch_files(watch(json!({ "watchProjects": "all" })), callback)
        .await
        .unwrap();
    let refused = client
        .watch_files(watch(json!({ "watchProjects": ["app"] })), refused_callback)
        .await;
    wait_for(&log, 1).await;

    assert!(matches!(
        refused,
        Err(DaemonClientError::RegistrationFailed(_))
    ));
    assert!(matches!(log.lock().unwrap()[0], SubscriptionEvent::Data(_)));
    kept.unsubscribe();
    join(server).await;
}

#[tokio::test]
async fn a_pending_registration_fails_when_the_daemon_disconnects() {
    let fake = Fake::new();
    let server = fake.serve(vec![Box::new(|s| {
        read_request(s);
    })]);
    let (_, callback) = events();

    let result = fake
        .client()
        .watch_files(watch(json!({ "watchProjects": "all" })), callback)
        .await;

    join(server).await;
    assert!(matches!(
        result,
        Err(DaemonClientError::RegistrationInterrupted)
    ));
}

#[tokio::test]
async fn a_pending_registration_fails_when_the_client_resets() {
    let fake = Fake::new();
    let (received, arrived) = std::sync::mpsc::channel();
    let server = fake.serve(vec![Box::new(move |s| {
        read_request(s);
        received.send(()).unwrap();
        std::thread::sleep(Duration::from_millis(300));
    })]);
    let client = fake.client();
    let (_, callback) = events();

    let registering = {
        let client = client.clone();
        tokio::spawn(async move {
            client
                .watch_files(watch(json!({ "watchProjects": "all" })), callback)
                .await
        })
    };
    tokio::task::spawn_blocking(move || arrived.recv().unwrap())
        .await
        .unwrap();
    client.reset().await;

    assert!(matches!(
        registering.await.unwrap(),
        Err(DaemonClientError::RegistrationInterrupted)
    ));
    join(server).await;
}

#[tokio::test]
async fn a_registration_the_daemon_never_acknowledges_times_out() {
    let fake = Fake::new();
    let server = fake.serve(vec![Box::new(|s| {
        read_request(s);
        std::thread::sleep(Duration::from_millis(300));
    })]);
    let mut client = fake.client();
    Arc::get_mut(&mut client.inner)
        .unwrap()
        .registration_timeout = Duration::from_millis(50);
    let (_, callback) = events();

    let result = client
        .watch_files(watch(json!({ "watchProjects": "all" })), callback)
        .await;

    join(server).await;
    assert!(matches!(
        result,
        Err(DaemonClientError::RegistrationTimeout)
    ));
}

/// Reads one request, or `None` once the client hangs up.
fn try_read_request(stream: &mut UnixStream) -> Option<Value> {
    let mut header = Vec::new();
    let mut byte = [0u8; 1];
    while byte[0] != b':' {
        if stream.read(&mut byte).ok()? == 0 {
            return None;
        }
        header.push(byte[0]);
    }
    let length: usize = String::from_utf8(header).ok()?["NX_MSG_".len()..]
        .trim_end_matches(':')
        .parse()
        .ok()?;
    let mut payload = vec![0u8; length];
    stream.read_exact(&mut payload).ok()?;
    let request: crate::native::ipc::value::DaemonValue =
        crate::native::ipc::message_pack::deserialize(&payload, None).ok()?;
    serde_json::to_value(request).ok()
}

/// Records a daemon on a fresh socket that serves every connection on its
/// own thread, as a real daemon does.
fn serve_every_connection(
    fake: &Fake,
    serve: impl Fn(usize, UnixStream) + Send + Sync + Clone + 'static,
) {
    fake.record(NX_VERSION, 1);
    let _ = std::fs::remove_file(&fake.socket_path);
    let listener = UnixListener::bind(&fake.socket_path).unwrap();
    std::thread::spawn(move || {
        for (index, stream) in listener.incoming().flatten().enumerate() {
            let serve = serve.clone();
            std::thread::spawn(move || serve(index, stream));
        }
    });
}

#[tokio::test]
async fn a_registration_that_replaces_a_reconnect_registers_every_watcher() {
    let fake = Fake::new();
    let requests = Arc::new(Mutex::new(Vec::new()));
    let sink = requests.clone();
    serve_every_connection(&fake, move |connection, mut s| {
        while let Some(request) = try_read_request(&mut s) {
            sink.lock().unwrap().push((connection, request.clone()));
            if request.get("registrationId").is_some() {
                respond(
                    &mut s,
                    json!({ "type": "FILE_WATCHER_REGISTERED", "registrationId": request["registrationId"] }),
                );
            }
        }
    });
    let client = fake.client();
    let (first_log, first) = events();
    let (_, second) = events();

    let first_handle = client
        .watch_files(watch(json!({ "watchProjects": ["one"] })), first)
        .await
        .unwrap();
    client.inner.file_watchers.drop_connection();
    let second_handle = client
        .watch_files(watch(json!({ "watchProjects": ["two"] })), second)
        .await
        .unwrap();

    let on_second_connection: Vec<Value> = requests
        .lock()
        .unwrap()
        .iter()
        .filter(|(connection, _)| *connection == 1)
        .map(|(_, request)| request["config"]["watchProjects"].clone())
        .collect();
    assert_eq!(on_second_connection, vec![json!(["one"]), json!(["two"])]);
    assert_eq!(
        first_log.lock().unwrap()[..],
        [SubscriptionEvent::Reconnected]
    );
    first_handle.unsubscribe();
    second_handle.unsubscribe();
}

#[tokio::test]
async fn a_new_registration_fails_when_a_reconnected_socket_closes() {
    let fake = Fake::new();
    let server = fake.serve(vec![
        Box::new(|s| {
            ack(s);
        }),
        Box::new(|s| {
            read_request(s);
            read_request(s);
        }),
    ]);
    let client = fake.client();
    let (log, first) = events();
    let (_, second) = events();

    let _first_handle = client
        .watch_files(watch(json!({ "watchProjects": ["one"] })), first)
        .await
        .unwrap();
    wait_for(&log, 2).await;
    let result = client
        .watch_files(watch(json!({ "watchProjects": ["two"] })), second)
        .await;

    join(server).await;
    assert_eq!(
        log.lock().unwrap()[..2],
        [
            SubscriptionEvent::Reconnecting,
            SubscriptionEvent::Reconnected
        ]
    );
    assert!(matches!(
        result,
        Err(DaemonClientError::RegistrationInterrupted)
    ));
}

#[tokio::test]
async fn a_watcher_that_starts_the_daemon_reports_it_for_metrics() {
    let fake = Fake::new();
    let (launcher, marker) = marking_launcher(&fake);
    let daemon = daemon_after_launch(
        &fake,
        marker,
        Box::new(|s| {
            ack(s);
            std::thread::sleep(Duration::from_millis(100));
        }),
    );
    let mut options = fake.options();
    options.launcher = Some(launcher);
    let connected = Arc::new(Mutex::new(Vec::new()));
    let sink = connected.clone();
    let hooks = DaemonClientHooks {
        on_connected: Some(Arc::new(move |pid| sink.lock().unwrap().push(pid))),
        ..Default::default()
    };
    let client = DaemonClient::new(options, hooks);
    let (_, callback) = events();

    let handle = client
        .watch_files(watch(json!({ "watchProjects": "all" })), callback)
        .await
        .unwrap();

    let connected = connected.lock().unwrap().clone();
    assert_eq!(connected.len(), 1);
    assert!(connected[0].is_some());
    handle.unsubscribe();
    join(daemon).await;
}

/// A socket the OS refuses to connect to, as another user's would be.
fn refused_socket(fake: &Fake) -> UnixListener {
    let listener = UnixListener::bind(&fake.socket_path).unwrap();
    std::fs::set_permissions(&fake.socket_path, std::fs::Permissions::from_mode(0o000)).unwrap();
    fake.record(NX_VERSION, 1);
    listener
}

#[tokio::test]
async fn reports_the_permission_refusal_instead_of_a_start_failure() {
    let fake = Fake::new();
    let _listener = refused_socket(&fake);
    let mut options = fake.options();
    options.launcher = Some(launcher(&fake, "exit 1"));

    let error = quick(DaemonClient::new(options, DaemonClientHooks::default()))
        .request::<Value>(glob(&["*"]), None)
        .await
        .unwrap_err();

    assert!(
        matches!(
            error,
            DaemonClientError::Connect {
                failure: ConnectFailure::PermissionDenied,
                ref socket_path,
                ..
            } if *socket_path == fake.socket_path
        ),
        "{error}"
    );
}

#[tokio::test]
async fn does_not_report_a_refusal_an_earlier_attempt_produced() {
    let fake = Fake::new();
    let listener = refused_socket(&fake);
    let mut options = fake.options();
    options.launcher = Some(launcher(&fake, "exit 1"));
    let client = quick(DaemonClient::new(options, DaemonClientHooks::default()));

    let first = client
        .request::<Value>(glob(&["*"]), None)
        .await
        .unwrap_err();
    drop(listener);
    std::fs::remove_file(&fake.socket_path).unwrap();
    std::fs::remove_file(fake.daemon_dir.join("server-process.json")).unwrap();
    let second = client
        .request::<Value>(glob(&["*"]), None)
        .await
        .unwrap_err();

    assert!(
        matches!(first, DaemonClientError::Connect { .. }),
        "{first}"
    );
    assert!(
        matches!(
            second,
            DaemonClientError::StartFailed {
                refused_bind: false
            }
        ),
        "{second}"
    );
}

#[tokio::test]
async fn a_project_graph_listener_refuses_a_graph_that_is_not_message_pack() {
    let fake = Fake::new();
    let v8_graph = [0xff, 0x0f, 0x6f, 0x22, 0x00];
    let server = fake.serve(vec![Box::new(move |s| {
        read_request(s);
        write_frame(s, &v8_graph);
        std::thread::sleep(Duration::from_millis(100));
    })]);
    let (log, callback) = events();
    let client = fake.client();

    let handle = client
        .register_project_graph_listener(callback)
        .await
        .unwrap();
    wait_for(&log, 1).await;

    assert!(matches!(
        &log.lock().unwrap()[0],
        SubscriptionEvent::Error { code: DaemonErrorCode::DaemonDeserialize, message }
            if message.contains("v8-serialized")
    ));
    handle.unsubscribe();
    join(server).await;
}

#[tokio::test]
async fn reports_the_probes_refusal_when_the_poll_finds_no_daemon() {
    let fake = Fake::new();
    let _listener = refused_socket(&fake);
    let record = fake.daemon_dir.join("server-process.json");
    let mut options = fake.options();
    // The "daemon" empties its process file and exits, so the poll reads no
    // socket and produces no errno of its own.
    options.launcher = Some(launcher(&fake, &format!(": > '{}'", record.display())));

    let error = quick(DaemonClient::new(options, DaemonClientHooks::default()))
        .request::<Value>(glob(&["*"]), None)
        .await
        .unwrap_err();

    assert!(
        matches!(
            error,
            DaemonClientError::Connect {
                failure: ConnectFailure::PermissionDenied,
                ref socket_path,
                ..
            } if *socket_path == fake.socket_path
        ),
        "{error}"
    );
}

#[tokio::test]
async fn the_experiment_mode_comes_from_the_options_not_the_environment() {
    let fake = Fake::new();
    let server = fake.serve(vec![Box::new(|s| {
        read_request(s);
        respond(s, json!(["native"]));
    })]);
    std::fs::write(
        fake.daemon_dir.join("server-process.json"),
        json!({
            "processId": 1,
            "socketPath": fake.socket_path,
            "nxVersion": NX_VERSION,
            "nativeExperiment": true,
        })
        .to_string(),
    )
    .unwrap();
    let mut native = fake.options();
    native.native_experiment = true;

    let files: Vec<String> = DaemonClient::new(native, DaemonClientHooks::default())
        .request(glob(&["*"]), None)
        .await
        .unwrap();
    let other_mode = fake.client().request::<Value>(glob(&["*"]), None).await;

    join(server).await;
    assert_eq!(files, vec!["native"]);
    assert!(
        matches!(other_mode, Err(DaemonClientError::StartFailed { .. })),
        "{other_mode:?}"
    );
}

#[tokio::test]
async fn overlapping_watch_registrations_register_each_config_once() {
    let fake = Fake::new();
    let (requests, record) = received();
    let server = fake.serve(vec![Box::new(move |s| {
        s.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        let mut acknowledged = 0;
        let mut second_configs = 0;
        while acknowledged < 2 {
            let request = read_request(s);
            if request["config"]["watchProjects"] == json!(["two"]) {
                second_configs += 1;
            }
            record(request.clone());
            if let Some(id) = request.get("registrationId") {
                respond(
                    s,
                    json!({ "type": "FILE_WATCHER_REGISTERED", "registrationId": id }),
                );
                acknowledged += 1;
            }
        }
        // The daemon pushes once per stored config that matches.
        for _ in 0..second_configs {
            respond(
                s,
                json!({
                    "changedProjects": ["two"],
                    "changedFiles": [{ "path": "two/a.ts", "type": "update" }]
                }),
            );
        }
        std::thread::sleep(Duration::from_millis(100));
    })]);
    let client = fake.client();
    let (first_events, first_callback) = events();
    let (second_events, second_callback) = events();

    // Hold the queue so both registrations are subscribed before either connects.
    let queue = client.queue().await;
    let mut first =
        Box::pin(client.watch_files(watch(json!({ "watchProjects": ["one"] })), first_callback));
    let mut second =
        Box::pin(client.watch_files(watch(json!({ "watchProjects": ["two"] })), second_callback));
    assert!(futures::poll!(first.as_mut()).is_pending());
    assert!(futures::poll!(second.as_mut()).is_pending());
    drop(queue);
    let (first, second) = tokio::join!(first, second);
    let (first, second) = (first.unwrap(), second.unwrap());
    join(server).await;

    let data = |log: &EventLog| {
        log.lock()
            .unwrap()
            .iter()
            .filter(|e| matches!(e, SubscriptionEvent::Data(_)))
            .count()
    };
    let reconnected = |log: &EventLog| {
        log.lock()
            .unwrap()
            .iter()
            .any(|e| matches!(e, SubscriptionEvent::Reconnected))
    };
    let requests = requests.lock().unwrap().clone();
    assert_eq!(requests.len(), 2, "{requests:?}");
    assert_eq!((data(&first_events), data(&second_events)), (1, 1));
    assert!(!reconnected(&second_events));
    first.unsubscribe();
    second.unsubscribe();
}

#[tokio::test]
async fn a_reply_whose_type_is_not_a_string_reaches_the_caller() {
    let fake = Fake::new();
    let reply = json!({ "type": 1, "result": "ok" });
    let sent = reply.clone();
    let server = fake.serve(vec![Box::new(move |s| {
        read_request(s);
        respond(s, sent);
    })]);

    let response: Value = fake
        .client()
        .request(
            DaemonRequest::ProcessInBackground {
                require_path: "./module".into(),
                data: Some(DaemonValue::Object(Default::default())),
            },
            None,
        )
        .await
        .unwrap();

    join(server).await;
    assert_eq!(response, reply);
}

fn message_pack(value: Value) -> Vec<u8> {
    crate::native::ipc::message_pack::encode(&serde_json::from_value::<DaemonValue>(value).unwrap())
        .unwrap()
}

#[tokio::test]
async fn reads_a_response_and_progress_the_daemon_sent_as_message_pack() {
    let fake = Fake::new();
    let server = fake.serve(vec![Box::new(|s| {
        read_request(s);
        write_frame(
            s,
            &message_pack(json!({ "type": "UPDATE_PROGRESS_MESSAGE", "message": "Hashing" })),
        );
        write_frame(s, &message_pack(json!(["packed"])));
    })]);
    let progress = Arc::new(Mutex::new(Vec::new()));
    let sink = progress.clone();

    let files: Vec<String> = fake
        .client()
        .request(
            glob(&["*"]),
            Some(Box::new(move |m| sink.lock().unwrap().push(m))),
        )
        .await
        .unwrap();

    join(server).await;
    assert_eq!(files, vec!["packed"]);
    assert_eq!(*progress.lock().unwrap(), vec!["Hashing"]);
}

#[tokio::test]
async fn a_file_watcher_reads_a_notification_sent_as_message_pack() {
    let fake = Fake::new();
    let packed = message_pack(json!({ "changedProjects": ["app"], "changedFiles": [] }));
    let expected = packed.clone();
    let server = fake.serve(vec![Box::new(move |s| {
        ack(s);
        write_frame(s, &packed);
        std::thread::sleep(Duration::from_millis(100));
    })]);
    let (log, callback) = events();
    let client = fake.client();

    let handle = client
        .watch_files(watch(json!({ "watchProjects": "all" })), callback)
        .await
        .unwrap();
    wait_for(&log, 1).await;

    assert_eq!(log.lock().unwrap()[0], SubscriptionEvent::Data(expected));
    handle.unsubscribe();
    join(server).await;
}

#[tokio::test]
async fn decodes_with_the_size_limit_the_client_was_built_with() {
    let fake = Fake::new();
    let server = fake.serve(vec![Box::new(move |s| {
        read_payload(s);
        // ["abcdef", ref 0 x4]: 21 bytes whose references add 24.
        let mut payload = vec![crate::native::ipc::message_pack::MESSAGE_PACK_MARKER];
        payload.extend([0x95, 0xa6, b'a', b'b', b'c', b'd', b'e', b'f']);
        for _ in 0..4 {
            payload.extend([0xd4, 0x02, 0x00]);
        }
        write_frame(s, &payload);
    })]);
    let mut options = fake.options();
    options.max_message_size = Some(22);

    let result: Result<Vec<String>, _> =
        quick(DaemonClient::new(options, DaemonClientHooks::default()))
            .request(glob(&["*"]), None)
            .await;

    join(server).await;
    let error = result.unwrap_err().to_string();
    assert!(
        error.contains("expand past the maximum message size"),
        "{error}"
    );
}

#[tokio::test]
async fn a_binary_client_writes_requests_as_message_pack() {
    let fake = Fake::new();
    let (requests, record) = received();
    let server = fake.serve(vec![Box::new(move |s| {
        let payload = read_payload(s);
        assert_eq!(
            payload[0],
            crate::native::ipc::message_pack::MESSAGE_PACK_MARKER
        );
        let request: DaemonValue =
            crate::native::ipc::message_pack::deserialize(&payload, None).unwrap();
        record(serde_json::to_value(&request).unwrap());
        let reply: DaemonValue = serde_json::from_value(json!(["a.ts"])).unwrap();
        write_frame(
            s,
            &crate::native::ipc::message_pack::encode(&reply).unwrap(),
        );
    })]);
    let files: Vec<String> = quick(DaemonClient::new(
        fake.options(),
        DaemonClientHooks::default(),
    ))
    .request(glob(&["*"]), None)
    .await
    .unwrap();

    join(server).await;
    assert_eq!(files, vec!["a.ts"]);
    assert_eq!(requests.lock().unwrap()[0]["type"], "GLOB");
}

#[derive(Clone, Default)]
struct LogBuffer(Arc<Mutex<Vec<u8>>>);

impl std::io::Write for LogBuffer {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

#[tokio::test]
async fn the_log_leaves_out_request_bodies_and_the_reflected_env() {
    let log = LogBuffer::default();
    let writer = log.clone();
    let _subscriber = tracing::subscriber::set_default(
        tracing_subscriber::fmt()
            .with_max_level(tracing::Level::TRACE)
            .with_writer(move || writer.clone())
            .finish(),
    );
    let fake = Fake::new();
    let (requests, record) = received();
    let server = fake.serve(vec![Box::new(move |s| {
        record(read_request(s));
        respond(s, json!(["reply-marker"]));
    })]);
    let hooks = DaemonClientHooks {
        client_env: Some(HashMap::from([(
            "NX_CLOUD_ACCESS_TOKEN".to_string(),
            "secret-token".to_string(),
        )])),
        ..Default::default()
    };

    let _: Vec<String> = DaemonClient::new(fake.options(), hooks)
        .request(glob(&["secret-pattern"]), None)
        .await
        .unwrap();

    join(server).await;
    assert_eq!(
        requests.lock().unwrap()[0]["env"]["NX_CLOUD_ACCESS_TOKEN"],
        "secret-token"
    );
    let log = String::from_utf8(log.0.lock().unwrap().clone()).unwrap();
    assert!(log.contains("daemon message out"), "{log}");
    assert!(log.contains("reply-marker"), "{log}");
    assert!(!log.contains("secret-token"), "{log}");
    assert!(!log.contains("secret-pattern"), "{log}");
}

fn graph_error() -> Value {
    json!({
        "error": { "name": "DaemonProjectGraphError", "message": "a plugin failed" },
        "projectGraph": null,
        "sourceMaps": null,
    })
}

#[tokio::test]
async fn a_file_watcher_registers_once_the_daemon_has_a_graph() {
    let fake = Fake::new();
    let (requests, record) = received();
    let again = record.clone();
    let server = fake.serve(vec![
        Box::new(move |s| {
            record(read_request(s));
            respond(s, json!({ "projectGraph": {}, "sourceMaps": {} }));
        }),
        Box::new(move |s| {
            again(ack(s));
            std::thread::sleep(Duration::from_millis(100));
        }),
    ]);
    let (_, callback) = events();

    let handle = fake
        .client()
        .register_file_watcher(watch(json!({ "watchProjects": "all" })), callback, None)
        .await
        .unwrap();

    let types: Vec<Value> = requests
        .lock()
        .unwrap()
        .iter()
        .map(|r| r["type"].clone())
        .collect();
    assert_eq!(
        types,
        vec![
            json!("REQUEST_PROJECT_GRAPH"),
            json!("REGISTER_FILE_WATCHER")
        ]
    );
    handle.unsubscribe();
    join(server).await;
}

#[tokio::test]
async fn a_file_watcher_that_allows_a_partial_graph_registers_despite_a_graph_error() {
    let fake = Fake::new();
    let (requests, record) = received();
    let server = fake.serve(vec![
        Box::new(|s| {
            read_request(s);
            respond(s, graph_error());
        }),
        Box::new(move |s| {
            record(ack(s));
            std::thread::sleep(Duration::from_millis(100));
        }),
    ]);
    let (_, callback) = events();

    let handle = fake
        .client()
        .register_file_watcher(
            watch(json!({ "watchProjects": "all", "allowPartialGraph": true })),
            callback,
            None,
        )
        .await
        .unwrap();

    assert_eq!(requests.lock().unwrap()[0]["type"], "REGISTER_FILE_WATCHER");
    handle.unsubscribe();
    join(server).await;
}

#[tokio::test]
async fn a_file_watcher_fails_on_a_graph_error_unless_it_allows_a_partial_graph() {
    for config in [
        json!({ "watchProjects": "all" }),
        json!({ "watchProjects": "all", "allowPartialGraph": false }),
    ] {
        let fake = Fake::new();
        let server = fake.serve(vec![Box::new(|s| {
            read_request(s);
            respond(s, graph_error());
        })]);
        let (_, callback) = events();

        let Err(error) = fake
            .client()
            .register_file_watcher(watch(config), callback, None)
            .await
        else {
            panic!("expected the graph check to fail");
        };

        join(server).await;
        assert!(error.is_project_graph_error(), "{error}");
        assert_eq!(error.to_string(), "a plugin failed");
    }
}

#[tokio::test]
async fn a_file_watcher_fails_on_a_daemon_error_that_is_not_a_graph_error() {
    let fake = Fake::new();
    let server = fake.serve(vec![Box::new(|s| {
        read_request(s);
        respond(s, json!({ "error": { "message": "boom" } }));
    })]);
    let (_, callback) = events();

    let Err(error) = fake
        .client()
        .register_file_watcher(
            watch(json!({ "watchProjects": "all", "allowPartialGraph": true })),
            callback,
            None,
        )
        .await
    else {
        panic!("expected the graph check to fail");
    };

    join(server).await;
    assert!(!error.is_project_graph_error(), "{error}");
    assert_eq!(error.to_string(), "boom");
}

#[tokio::test]
async fn the_trace_log_leaves_out_the_env_plugins_inject_before_tasks() {
    let log = LogBuffer::default();
    let writer = log.clone();
    let _subscriber = tracing::subscriber::set_default(
        tracing_subscriber::fmt()
            .with_max_level(tracing::Level::TRACE)
            .with_writer(move || writer.clone())
            .finish(),
    );
    let fake = Fake::new();
    let server = fake.serve(vec![Box::new(|s| {
        read_request(s);
        respond(s, json!([{ "NX_CLOUD_ACCESS_TOKEN": "injected-secret" }]));
        read_request(s);
        respond(s, json!(["reply-marker"]));
    })]);
    let client = fake.client();
    let context: DaemonValue = serde_json::from_value(json!({})).unwrap();

    let envs: Value = client
        .request(DaemonRequest::PreTasksExecution { context }, None)
        .await
        .unwrap();
    let _: Vec<String> = client.request(glob(&["*"]), None).await.unwrap();

    join(server).await;
    assert_eq!(envs[0]["NX_CLOUD_ACCESS_TOKEN"], "injected-secret");
    let log = String::from_utf8(log.0.lock().unwrap().clone()).unwrap();
    assert!(log.contains("PRE_TASKS_EXECUTION"), "{log}");
    assert!(log.contains("reply-marker"), "{log}");
    assert!(!log.contains("injected-secret"), "{log}");
}

#[tokio::test]
async fn the_task_orchestrator_hashes_through_the_daemon_as_daemon_based_task_hasher_does() {
    use crate::native::tasks::details::TaskDetails;
    use crate::native::tasks::hashing::task_hashing::{DaemonHasher, TaskHashing};
    let fake = Fake::new();
    let (requests, record) = received();
    let server = fake.serve(vec![Box::new(move |s| {
        record(read_request(s));
        respond(
            s,
            json!([{
                "value": "full-a",
                "details": { "command": "cmd-a", "nodes": { "n": "v" }, "implicitDeps": {}, "runtime": {} },
                "inputs": { "files": ["a.ts"], "runtime": [], "environment": ["E"], "depOutputs": [], "external": [] },
            }, { "error": "b has no inputs" }]),
        );
    })]);
    let db = crate::native::db::shared_db_connection(fake.daemon_dir.clone(), None).unwrap();
    let graph = json!({ "tasks": { "a": { "id": "a" }, "b": { "id": "b" } }, "roots": [] });
    let hasher = DaemonHasher {
        client: fake.client(),
        runner_options: serde_json::from_value(json!({ "cacheDirectory": "c" })).unwrap(),
        task_graph: serde_json::from_value(graph.clone()).unwrap(),
        cwd: "/cwd".into(),
        ultracache_configurations_version: None,
        details: TaskDetails::new(&napi::bindgen_prelude::External::new(db)).unwrap(),
    };
    let envs = HashMap::from([(
        "a".to_string(),
        HashMap::from([("E".to_string(), "1".to_string())]),
    )]);
    let mut hashes =
        tokio::task::spawn_blocking(move || hasher.hash(vec!["a".into(), "b".into()], envs, true))
            .await
            .unwrap()
            .unwrap();

    join(server).await;
    let request = requests.lock().unwrap().remove(0);
    assert_eq!(request["type"], "HASH_TASKS_SETTLED");
    assert_eq!(request["tasks"], json!([{ "id": "a" }, { "id": "b" }]));
    assert_eq!(request["taskGraph"], graph);
    assert_eq!(request["runnerOptions"], json!({ "cacheDirectory": "c" }));
    assert_eq!(request["collectInputs"], true);
    assert_eq!(
        request["taskEnvs"],
        json!({ "envs": [{ "E": "1" }], "envIndexByTask": { "a": 0 } })
    );
    assert_eq!(
        hashes.remove("b").unwrap().err().as_deref(),
        Some("b has no inputs")
    );
    let hash = hashes.remove("a").unwrap().unwrap();
    assert_eq!(hash.value, "full-a");
    assert_eq!(hash.command.as_deref(), Some("cmd-a"));
    assert_eq!(hash.details, json!({ "n": "v" }));
    assert_eq!(hash.inputs.unwrap().files, vec!["a.ts".to_string()]);
}
