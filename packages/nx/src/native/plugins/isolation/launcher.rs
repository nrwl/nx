//! How the isolated plugin client starts a worker.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tokio::process::{ChildStderr, ChildStdout};
use tokio::sync::{oneshot, watch};

use super::error::WorkerExit;
use super::worker::lock;

/// A fresh socket path on each call, or why none could be had. It runs on a
/// tokio thread, so it must not read the environment.
pub type SocketPathSource = Arc<dyn Fn() -> Result<PathBuf, String> + Send + Sync>;

/// Makes the worker write MessagePack, the only format the client reads.
pub(super) const MESSAGE_PACK_ENV: [(&str, &str); 2] = [
    ("NX_NATIVE_EXPERIMENT", "true"),
    ("NX_USE_BINARY_SERIALIZER", "true"),
];

/// Starts each worker on a fresh socket path, which goes into `args` at
/// `socket_arg`.
pub struct IsolatedPluginLauncher {
    pub program: String,
    pub args: Vec<String>,
    pub socket_arg: usize,
    pub cwd: PathBuf,
    next: Mutex<NextWorker>,
}

/// What the next worker starts with.
struct NextWorker {
    env: HashMap<String, String>,
    socket_path: SocketPathSource,
}

pub enum LaunchError {
    SocketPath(String),
    Spawn(std::io::Error),
}

/// A started worker. Sending on `kill` kills it; `exited` says how it ended.
pub struct WorkerProcess {
    pub socket_path: PathBuf,
    pub pid: Option<u32>,
    pub stdout: Option<ChildStdout>,
    pub stderr: Option<ChildStderr>,
    pub exited: watch::Receiver<Option<WorkerExit>>,
    pub kill: oneshot::Sender<()>,
}

impl IsolatedPluginLauncher {
    pub fn new(
        program: String,
        args: Vec<String>,
        socket_arg: usize,
        cwd: PathBuf,
        socket_path: SocketPathSource,
        env: HashMap<String, String>,
    ) -> Self {
        Self {
            program,
            args,
            socket_arg,
            cwd,
            next: Mutex::new(NextWorker { env, socket_path }),
        }
    }

    pub fn set_env(&self, env: HashMap<String, String>) {
        lock(&self.next).env = env;
    }

    pub fn set_socket_path(&self, socket_path: SocketPathSource) {
        lock(&self.next).socket_path = socket_path;
    }

    pub fn spawn(&self) -> Result<WorkerProcess, LaunchError> {
        let next_socket = lock(&self.next).socket_path.clone();
        let socket_path = next_socket().map_err(LaunchError::SocketPath)?;
        let mut child = self
            .command(&socket_path)
            .spawn()
            .map_err(LaunchError::Spawn)?;
        let (stdout, stderr) = (child.stdout.take(), child.stderr.take());
        let pid = child.id();
        let (exited, kill) = watch_exit(child);
        Ok(WorkerProcess {
            socket_path,
            pid,
            stdout,
            stderr,
            exited,
            kill,
        })
    }

    fn command(&self, socket_path: &Path) -> tokio::process::Command {
        let (before, after) = self.args.split_at(self.socket_arg.min(self.args.len()));
        let next = lock(&self.next);
        let mut command = tokio::process::Command::new(&self.program);
        command
            .args(before)
            .arg(socket_path)
            .args(after)
            .env_clear()
            .envs(&next.env)
            .envs(MESSAGE_PACK_ENV)
            .current_dir(&self.cwd)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(false);
        // A session of its own, as `detached: true` gives the TS client's
        // worker. A process group alone keeps the terminal, and a command that
        // prompts on it from the background would stop the worker.
        #[cfg(unix)]
        unsafe {
            command.pre_exec(|| nix::unistd::setsid().map(|_| ()).map_err(Into::into));
        }
        #[cfg(windows)]
        {
            const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            command.creation_flags(CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW);
        }
        command
    }
}

/// Reaps the worker whenever it exits and publishes how. Sending on the
/// returned channel kills it.
fn watch_exit(
    mut child: tokio::process::Child,
) -> (watch::Receiver<Option<WorkerExit>>, oneshot::Sender<()>) {
    let (exit_tx, exit_rx) = watch::channel(None);
    let (kill_tx, kill_rx) = oneshot::channel::<()>();
    tokio::spawn(async move {
        let status = tokio::select! {
            status = child.wait() => status,
            Ok(()) = kill_rx => {
                let _ = child.start_kill();
                child.wait().await
            }
        };
        let _ = exit_tx.send(Some(WorkerExit::of(status)));
    });
    (exit_rx, kill_tx)
}

/// The pid for diagnostics, a counter so ids never repeat in this process,
/// and random bytes for a pid reused across runs.
pub fn socket_id() -> String {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let counter = COUNTER.fetch_add(1, Ordering::Relaxed);
    let random = u32::from_be_bytes(rand::random());
    format!("{}-{}-{random:08x}", std::process::id(), base36(counter))
}

fn base36(mut n: u64) -> String {
    const DIGITS: &[u8; 36] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let mut digits = Vec::new();
    loop {
        digits.push(DIGITS[(n % 36) as usize]);
        n /= 36;
        if n == 0 {
            break;
        }
    }
    digits.reverse();
    String::from_utf8(digits).expect("ASCII digits")
}

/// The worker replaces its environment with one it is sent, so that one
/// must keep asking for MessagePack.
pub(super) fn with_message_pack_env(mut env: HashMap<String, String>) -> HashMap<String, String> {
    env.extend(MESSAGE_PACK_ENV.map(|(k, v)| (k.to_owned(), v.to_owned())));
    env
}
