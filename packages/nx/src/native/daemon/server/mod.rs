//! The daemon server behind `NX_NATIVE_EXPERIMENT`, run by the `nx` binary.
//!
//! It owns the socket, the watch, the workspace context, task history and the
//! Nx Console and AI agent prompt statuses. It builds the project graph and
//! answers its listeners, task hashing, `nx watch` and the task execution
//! hooks, unless `NX_ISOLATE_PLUGINS=false` leaves the graph to the host. A JS
//! host serves what runs Node code: sync generators, `processInBackground`,
//! affected task selection, and the calls the daemon makes into JS.
//!
//! Its clients are native clients, so it reads and writes only MessagePack.

mod envelope;
mod file_watchers;
mod graph;
mod handlers;
mod hashing;
mod host;
pub mod host_protocol;
mod lifecycle;
mod plugins;
mod progress;
mod prompts;
mod reply;
mod state;
#[cfg(all(test, unix))]
mod tests;

use std::path::{Path, PathBuf};
use std::sync::Arc;

use interprocess::local_socket::tokio::{Stream, prelude::*};
use interprocess::local_socket::{GenericFilePath, ListenerOptions, ToFsName};
use tokio::io::AsyncWriteExt;
use tokio::sync::mpsc;

use crate::daemon::log_rotation::start_daemon_log_rotation;
use crate::utils::socket_path::{SocketKind, socket_dir_details};
use crate::workspace::context::{WorkspaceContext, WorkspaceContextOptions};
use nx_ipc::framing::{Format, FrameError, deserialize, format_of, max_message_size, read_frame};

use envelope::Envelope;
use handlers::{After, RustRequest};
use host::HostLauncher;
use state::{ClientOut, State};

/// The exit code that tells a client the socket could not be bound for lack
/// of permission, as `SOCKET_REFUSED_EXIT_CODE` does for the TS server.
pub const SOCKET_REFUSED_EXIT_CODE: i32 = 78;

/// The hidden `nx` command that runs the server. `nx daemon` is the user's.
pub const COMMAND: &str = "_daemon";

/// What `nx _daemon` is started with.
#[derive(Debug, Clone)]
pub struct DaemonArgs {
    pub workspace_root: String,
    pub workspace_data_directory: PathBuf,
    /// Where the workspace database is, which checkouts of one repository
    /// share. Only JS resolves it.
    pub db_directory: PathBuf,
    pub cache_directory: Option<String>,
    pub nx_version: String,
    /// The `package.json` of the nx the workspace has installed. The daemon
    /// stops when its version stops being `nx_version`.
    pub installed_nx_package_json: Option<PathBuf>,
    pub node: PathBuf,
    pub node_args: Vec<String>,
    pub js_host_script: PathBuf,
    /// This process's own command line, to start a replacement with.
    pub relaunch: Vec<String>,
    /// Whether the daemon builds the project graph itself, as the TS daemon
    /// does on the native engine: only with plugins isolated, the default.
    /// Otherwise the JS host builds it.
    pub graph_in_rust: bool,
}

#[derive(Debug, Clone)]
pub struct ServerOptions {
    pub args: DaemonArgs,
    pub daemon_dir: PathBuf,
    pub socket_path: PathBuf,
    pub workspace_data_directory: PathBuf,
}

pub fn log(message: impl AsRef<str>) {
    println!(
        "[NX Daemon Server] - {} - {}",
        lifecycle::iso_now(),
        message.as_ref()
    );
}

/// Runs the daemon until something stops it, and returns the exit code.
pub fn run(args: DaemonArgs) -> i32 {
    let runtime = match tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
    {
        Ok(runtime) => runtime,
        Err(e) => {
            log(format!("Could not start the async runtime: {e}"));
            return 1;
        }
    };
    let launcher = HostLauncher::Node {
        node: args.node.clone(),
        node_args: args.node_args.clone(),
        script: args.js_host_script.clone(),
        cwd: PathBuf::from(&args.workspace_root),
        log_file: args.workspace_data_directory.join("d").join("daemon.log"),
    };
    runtime.block_on(serve(args, launcher))
}

async fn serve(args: DaemonArgs, launcher: HostLauncher) -> i32 {
    let daemon_dir = args.workspace_data_directory.join("d");
    if let Err(e) = std::fs::create_dir_all(&daemon_dir) {
        log(format!("Could not create {}: {e}", daemon_dir.display()));
        return 1;
    }
    start_daemon_log_rotation(daemon_dir.join("daemon.log"));
    let socket_path = match socket_dir_details(SocketKind::Daemon, &args.workspace_root, None) {
        Ok(details) if !details.path.is_empty() => PathBuf::from(details.path),
        Ok(details) => {
            log(format!(
                "Nx could not establish a socket directory: {}",
                details.refusal_error.unwrap_or_default()
            ));
            return 1;
        }
        Err(e) => {
            log(format!("{e:#}"));
            return 1;
        }
    };
    let options = ServerOptions {
        workspace_data_directory: args.workspace_data_directory.clone(),
        daemon_dir,
        socket_path,
        args,
    };

    let context = match WorkspaceContext::new(
        options.args.workspace_root.clone(),
        options.workspace_data_directory.display().to_string(),
        options.args.cache_directory.clone(),
        Some(WorkspaceContextOptions {
            watch: Some(true),
            always_watch: Some(vec![lifecycle::relative_server_process(&options)]),
        }),
    ) {
        Ok(context) => context,
        Err(e) => {
            log(format!("Could not set up the workspace context: {e:#}"));
            return 1;
        }
    };

    let state = State::new(options, context, launcher);
    lifecycle::subscribe_to_workspace(&state);
    if state.graph_in_rust {
        graph::start_engine(&state);
    }
    start(state).await
}

/// Listens on the daemon socket and serves until a stop is requested.
async fn start(state: Arc<State>) -> i32 {
    let options = &state.options;
    log(format!(
        "New daemon starting for {}",
        options.args.workspace_root
    ));
    if let Err(e) = lifecycle::write_process_json(options) {
        log(format!("Could not write the daemon's process file: {e}"));
        return 1;
    }
    if !cfg!(windows) {
        let _ = std::fs::remove_file(&options.socket_path);
    }
    let listener = match options
        .socket_path
        .as_path()
        .to_fs_name::<GenericFilePath>()
        .and_then(|name| owner_only(ListenerOptions::new().name(name))?.create_tokio())
    {
        Ok(listener) => listener,
        Err(e) => {
            log(format!(
                "Failed to listen on: {} ({e})",
                options.socket_path.display()
            ));
            lifecycle::delete_process_json(options);
            return if matches!(e.kind(), std::io::ErrorKind::PermissionDenied) {
                SOCKET_REFUSED_EXIT_CODE
            } else {
                1
            };
        }
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        // Linux gates connect() on write permission to the socket file.
        let _ =
            std::fs::set_permissions(&options.socket_path, std::fs::Permissions::from_mode(0o600));
    }
    log(format!(
        "Started listening on: {}",
        options.socket_path.display()
    ));

    lifecycle::spawn_checks(Arc::clone(&state));
    lifecycle::spawn_signal_handlers(Arc::clone(&state));

    let mut stop = state.shutdown_requested();
    let reason = loop {
        tokio::select! {
            accepted = listener.accept() => match accepted {
                Ok(stream) => {
                    tokio::spawn(serve_client(Arc::clone(&state), stream));
                }
                Err(e) => log(format!("Failed to accept a connection: {e}")),
            },
            changed = stop.changed() => {
                if changed.is_err() {
                    break "the daemon state was dropped".to_string();
                }
                if let Some(reason) = stop.borrow().clone() {
                    break reason;
                }
            }
        }
    };

    // No new client gets in while the daemon stops.
    drop(listener);
    lifecycle::stop(&state, &reason).await;
    0
}

/// Limits a listener to this user. A Windows named pipe's default security
/// descriptor lets every local user open it for reading; unix sockets get
/// their mode set once bound.
#[cfg(windows)]
pub(super) fn owner_only(options: ListenerOptions<'_>) -> std::io::Result<ListenerOptions<'_>> {
    use interprocess::os::windows::local_socket::ListenerOptionsExt;
    use interprocess::os::windows::security_descriptor::SecurityDescriptor;
    // Protected DACL: full access for the owner and SYSTEM, nobody else.
    let sddl = widestring::u16cstr!("D:P(A;;GA;;;OW)(A;;GA;;;SY)");
    Ok(options.security_descriptor(SecurityDescriptor::deserialize(sddl)?))
}

#[cfg(not(windows))]
pub(super) fn owner_only(options: ListenerOptions<'_>) -> std::io::Result<ListenerOptions<'_>> {
    Ok(options)
}

pub(super) fn frame(payload: &[u8]) -> Vec<u8> {
    let mut out = format!("NX_MSG_{}:", payload.len()).into_bytes();
    out.extend_from_slice(payload);
    out
}

async fn serve_client(state: Arc<State>, stream: Stream) {
    let (mut reader, mut writer) = stream.split();
    let (tx, mut rx) = mpsc::unbounded_channel();
    let id = state.add_client(tx.clone());
    log(format!(
        "Established a connection. Number of open connections: {}",
        state.open_connections()
    ));

    let writing = async {
        while let Some(out) = rx.recv().await {
            match out {
                ClientOut::Bytes(bytes) => {
                    if writer.write_all(&bytes).await.is_err() {
                        break;
                    }
                }
                ClientOut::Close => break,
            }
        }
        let _ = writer.shutdown().await;
    };

    let max_message_size = max_message_size();
    let reading = async {
        loop {
            match read_frame(&mut reader, max_message_size).await {
                Ok(Some(payload)) => handle_message(&state, id, &tx, payload).await,
                Ok(None) => break,
                Err(FrameError::Framing(message)) => {
                    log(format!("Framing error: {message}"));
                    let reply = reply::error("Malformed message", &message);
                    let _ = tx.send(ClientOut::Bytes(frame(&reply)));
                    let _ = tx.send(ClientOut::Close);
                    // The writer ends the connection once the reply is out.
                    std::future::pending::<()>().await;
                }
                Err(_) => break,
            }
        }
    };

    tokio::select! {
        _ = writing => {}
        _ = reading => {}
    }
    state.remove_client(id);
    log(format!(
        "Closed a connection. Number of open connections: {}",
        state.open_connections()
    ));
}

fn same_workspace_root(a: &str, b: &str) -> bool {
    fn normalize(root: &str) -> String {
        let normalized: PathBuf = Path::new(root).components().collect();
        let normalized = normalized.display().to_string();
        if cfg!(windows) {
            normalized.to_lowercase()
        } else {
            normalized
        }
    }
    normalize(a) == normalize(b)
}

async fn handle_message(
    state: &Arc<State>,
    id: u32,
    tx: &mpsc::UnboundedSender<ClientOut>,
    payload: Vec<u8>,
) {
    state.touch();
    let send = |bytes: Vec<u8>| {
        let _ = tx.send(ClientOut::Bytes(frame(&bytes)));
    };
    let fail = |description: &str, message: &str| send(reply::error(description, message));

    // Only the native client starts this daemon, and it writes only
    // MessagePack. A client of the other mode restarts the daemon instead.
    if format_of(&payload) != Format::MessagePack {
        return fail(
            "Invalid payload from the client",
            "The native Nx Daemon reads only MessagePack. Run `nx daemon --stop` and run the command again.",
        );
    }
    if let Some(error) = state.watcher_error() {
        fail(
            &format!(
                "File watcher error in the workspace '{}'.",
                state.options.args.workspace_root
            ),
            &error,
        );
        state.shutdown(format!("the workspace watcher failed: {error}"));
        return;
    }

    let envelope: Envelope = match deserialize(&payload, max_message_size()) {
        Ok(envelope) => envelope,
        Err(e) => return fail("Invalid payload from the client", &e.to_string()),
    };
    if let Some(root) = &envelope.workspace_root
        && !same_workspace_root(root, &state.options.args.workspace_root)
    {
        return fail(
            "Workspace root mismatch",
            &format!(
                "The Nx Daemon for '{}' received a message from a different workspace ('{root}') and refused to process it. This usually means multiple workspaces are sharing a socket directory; ensure NX_SOCKET_DIR (or NX_DAEMON_SOCKET_DIR) is not set to a shared location.",
                state.options.args.workspace_root
            ),
        );
    }
    if let Some(env) = envelope.env {
        if state.graph_in_rust {
            state.apply_client_env(id, env).await;
        } else {
            state.set_client_env(id, env);
        }
    }
    let Some(kind) = envelope.kind else {
        return fail("Invalid payload from the client", "The message has no type");
    };
    log(format!("Received MessagePack message of type {kind}"));

    if state.graph_in_rust {
        match kind.as_str() {
            "REQUEST_PROJECT_GRAPH" => {
                return send(graph::current_for(state, id).await.reply());
            }
            // Pushed each new graph; never answered.
            "REGISTER_PROJECT_GRAPH_LISTENER" => return state.add_graph_listener(id),
            "REGISTER_FILE_WATCHER" => {
                #[derive(serde::Deserialize)]
                #[serde(rename_all = "camelCase")]
                struct Register {
                    config: crate::daemon::messages::FileWatcherConfig,
                    registration_id: Option<String>,
                }
                let register: Register = match deserialize(&payload, max_message_size()) {
                    Ok(register) => register,
                    Err(e) => return fail(&format!("[{kind}]"), &e.to_string()),
                };
                if let Some(reply) =
                    file_watchers::register(state, id, register.config, register.registration_id)
                {
                    send(reply);
                }
                return;
            }
            "HASH_TASKS" | "HASH_TASKS_SETTLED" | "HASH_TASKS_UPFRONT" => {
                let request = match deserialize(&payload, max_message_size()) {
                    Ok(request) => request,
                    Err(e) => return fail(&format!("[{kind}]"), &e.to_string()),
                };
                let answer = match kind.as_str() {
                    "HASH_TASKS_SETTLED" => hashing::Answer::Settled,
                    "HASH_TASKS_UPFRONT" => hashing::Answer::Upfront,
                    _ => hashing::Answer::All,
                };
                return match hashing::hash_tasks(state, request, answer).await {
                    Ok(reply) => send(reply),
                    Err(e) => fail(&format!("[{kind}]"), &format!("{e:#}")),
                };
            }
            kind if plugins::TYPES.contains(&kind) => {
                let message = match deserialize(&payload, max_message_size()) {
                    Ok(message) => message,
                    Err(e) => return fail(&format!("[{kind}]"), &e.to_string()),
                };
                match plugins::handle(state, kind, message).await {
                    Ok(plugins::Handled::Reply(reply)) => return send(reply),
                    Ok(plugins::Handled::Failed(description, message)) => {
                        return fail(description, &message);
                    }
                    Ok(plugins::Handled::NotLoaded) => {}
                    Err(e) => return fail(&format!("[{kind}]"), &format!("{e:#}")),
                }
            }
            _ => {}
        }
    }

    if prompts::TYPES.contains(&kind.as_str()) {
        let message = match deserialize(&payload, max_message_size()) {
            Ok(message) => message,
            Err(e) => return fail(&format!("[{kind}]"), &e.to_string()),
        };
        return match prompts::handle(state, id, &kind, message).await {
            Ok(reply) => send(reply),
            Err(e) => fail(&format!("[{kind}]"), &format!("{e:#}")),
        };
    }

    if RustRequest::TYPES.contains(&kind.as_str()) {
        let request: RustRequest = match deserialize(&payload, max_message_size()) {
            Ok(request) => request,
            Err(e) => return fail(&format!("[{kind}]"), &e.to_string()),
        };
        let handled = {
            let state = Arc::clone(state);
            let open = state.open_connections();
            tokio::task::spawn_blocking(move || handlers::handle(&state, request, open)).await
        };
        match handled {
            Ok(Ok((reply, after))) => {
                send(reply);
                if let After::Shutdown(reason) = after {
                    state.shutdown(reason);
                }
            }
            Ok(Err(e)) => fail(&format!("[{kind}]"), &format!("{e:#}")),
            Err(e) => fail(&format!("[{kind}]"), &e.to_string()),
        }
    } else if <crate::daemon::messages::DaemonRequest as strum::VariantNames>::VARIANTS
        .contains(&kind.as_str())
    {
        // The host's graph readers serve the graph as of this request.
        if state.graph_in_rust && kind == "SELECT_AFFECTED_TASKS" {
            graph::current_for(state, id).await;
        } else if state.graph_in_rust && state::settles_before(&kind) {
            graph::current(state).await;
        }
        let state = Arc::clone(state);
        let _ =
            tokio::task::spawn_blocking(move || state.forward_to_host(id, payload, &kind)).await;
    } else {
        fail(
            "Invalid payload from the client",
            &format!("Unsupported message type '{kind}'"),
        );
    }
}
