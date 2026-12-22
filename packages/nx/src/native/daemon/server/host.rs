//! Starts the JS host and carries frames to and from it.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use interprocess::local_socket::tokio::{Listener, Stream, prelude::*};
use interprocess::local_socket::{GenericFilePath, ListenerOptions, ToFsName};
use tokio::io::AsyncWriteExt;
use tokio::sync::{mpsc, oneshot};

use crate::ipc::framing::{read_frame, write_frame};

use super::host_protocol::{Frame, FrameKind, HostToDaemon};
use super::log;
use super::state::{ClientOut, State};

/// How long a started host has to connect.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(60);
/// How long a stopping host gets to clean up and exit before it is killed.
const EXIT_GRACE: Duration = Duration::from_secs(5);

#[derive(Clone)]
pub enum HostLauncher {
    /// `node [node args] <script>`, which reads the channel path from
    /// `NX_DAEMON_JS_HOST_SOCKET`.
    Node {
        node: PathBuf,
        node_args: Vec<String>,
        script: PathBuf,
        cwd: PathBuf,
        log_file: PathBuf,
    },
    /// Runs the host in this process; for tests.
    #[cfg(test)]
    InProcess(Arc<dyn Fn(PathBuf) + Send + Sync>),
}

pub struct HostLink {
    pub generation: u64,
    tx: mpsc::UnboundedSender<Frame>,
    stop: Option<oneshot::Sender<()>>,
    done: tokio::task::JoinHandle<()>,
}

impl HostLink {
    pub fn send(&self, frame: Frame) {
        let _ = self.tx.send(frame);
    }

    /// Waits for a host that was told to shut down to clean up and exit,
    /// and kills it if it outlasts the grace period.
    pub async fn wait_or_kill(mut self) {
        if tokio::time::timeout(EXIT_GRACE, &mut self.done)
            .await
            .is_err()
        {
            if let Some(stop) = self.stop.take() {
                let _ = stop.send(());
            }
            let _ = self.done.await;
        }
    }
}

fn channel_path(socket_path: &Path, generation: u64) -> PathBuf {
    if cfg!(windows) {
        PathBuf::from(format!("{}-host{generation}", socket_path.display()))
    } else {
        socket_path.with_file_name(format!("h{generation}.sock"))
    }
}

impl HostLauncher {
    /// Listens on a fresh channel, starts the host, and serves the channel
    /// once it connects. Frames sent before then wait in the queue.
    pub fn start(&self, state: Arc<State>, generation: u64) -> HostLink {
        let (tx, rx) = mpsc::unbounded_channel();
        let (stop_tx, stop_rx) = oneshot::channel();
        let path = channel_path(&state.options.socket_path, generation);
        let launcher = self.clone();
        let done = tokio::spawn(async move {
            let reason = match launcher.run(&state, &path, rx, stop_rx).await {
                Ok(reason) => reason,
                Err(e) => format!("{e:#}"),
            };
            if !cfg!(windows) {
                let _ = std::fs::remove_file(&path);
            }
            state.host_exited(generation, &reason);
        });
        HostLink {
            generation,
            tx,
            stop: Some(stop_tx),
            done,
        }
    }

    async fn run(
        &self,
        state: &Arc<State>,
        path: &Path,
        rx: mpsc::UnboundedReceiver<Frame>,
        stop: oneshot::Receiver<()>,
    ) -> anyhow::Result<String> {
        if !cfg!(windows) {
            let _ = std::fs::remove_file(path);
        }
        let listener =
            super::owner_only(ListenerOptions::new().name(path.to_fs_name::<GenericFilePath>()?))?
                .create_tokio()?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
        }

        match self {
            HostLauncher::Node {
                node,
                node_args,
                script,
                cwd,
                log_file,
            } => {
                let open_log = || {
                    std::fs::OpenOptions::new()
                        .create(true)
                        .append(true)
                        .open(log_file)
                };
                let mut command = tokio::process::Command::new(node);
                // The daemon has no console, so without this Windows gives
                // the host a visible window of its own.
                #[cfg(windows)]
                {
                    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
                    command.creation_flags(CREATE_NO_WINDOW);
                }
                let mut child = command
                    .args(node_args)
                    .arg(script)
                    .current_dir(cwd)
                    .env("NX_DAEMON_JS_HOST_SOCKET", path)
                    .env(
                        "NX_DAEMON_GRAPH_IN_RUST",
                        if state.graph_in_rust { "true" } else { "false" },
                    )
                    .stdin(std::process::Stdio::null())
                    .stdout(open_log()?)
                    .stderr(open_log()?)
                    .kill_on_drop(true)
                    .spawn()?;
                log(format!(
                    "Started the JS host (pid {})",
                    child.id().unwrap_or_default()
                ));
                tokio::select! {
                    result = serve(state, listener, rx) => result,
                    status = child.wait() => Ok(format!("the host process exited with {}", status?)),
                    _ = stop => {
                        let _ = child.start_kill();
                        let _ = child.wait().await;
                        Ok("the daemon killed it".into())
                    }
                }
            }
            #[cfg(test)]
            HostLauncher::InProcess(run) => {
                run(path.to_path_buf());
                tokio::select! {
                    result = serve(state, listener, rx) => result,
                    _ = stop => Ok("the daemon stopped it".into()),
                }
            }
        }
    }
}

async fn serve(
    state: &Arc<State>,
    listener: Listener,
    mut rx: mpsc::UnboundedReceiver<Frame>,
) -> anyhow::Result<String> {
    let stream: Stream = tokio::time::timeout(CONNECT_TIMEOUT, listener.accept())
        .await
        .map_err(|_| anyhow::anyhow!("the host did not connect within {CONNECT_TIMEOUT:?}"))??;
    let (mut reader, mut writer) = stream.split();

    let writing = async {
        while let Some(frame) = rx.recv().await {
            write_frame(&mut writer, &frame.encode()).await?;
        }
        let _ = writer.shutdown().await;
        anyhow::Ok("the daemon closed the channel".to_string())
    };

    let reading = async {
        while let Some(payload) = read_frame(&mut reader, None).await? {
            let frame = Frame::decode(payload).map_err(anyhow::Error::msg)?;
            match frame.kind {
                FrameKind::ClientData => {
                    state.write_to_client(frame.connection, ClientOut::Bytes(frame.body))
                }
                FrameKind::ClientEnd => state.write_to_client(frame.connection, ClientOut::Close),
                FrameKind::Control => {
                    let message: HostToDaemon =
                        crate::ipc::framing::deserialize(&frame.body, None)?;
                    match message {
                        HostToDaemon::HostReady => log("The JS host is ready"),
                        HostToDaemon::InvalidateGraph => {
                            super::graph::enqueue(state, super::graph::EngineOp::Invalidate)
                        }
                        HostToDaemon::SetWorkerEnv { env, spawn_env } => super::graph::enqueue(
                            state,
                            super::graph::EngineOp::WorkerEnv { env, spawn_env },
                        ),
                        HostToDaemon::Reply { id, value, error } => state.complete_call(
                            id,
                            match error {
                                Some(error) => Err(error),
                                None => Ok(value.unwrap_or(crate::ipc::value::DaemonValue::Null)),
                            },
                        ),
                    }
                }
            }
        }
        anyhow::Ok("the host closed the channel".to_string())
    };

    tokio::select! {
        result = writing => result,
        result = reading => result,
    }
}
