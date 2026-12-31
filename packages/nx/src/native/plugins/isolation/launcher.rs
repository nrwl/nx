//! How the isolated plugin client starts a worker.

use std::collections::HashMap;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tokio::process::{ChildStderr, ChildStdout};
use tokio::sync::{oneshot, watch};

use super::error::WorkerExit;
use super::tracer::{TraceLog, Tracer};
use super::worker::lock;

/// A fresh socket path on each call, or why none could be had. It runs on a
/// tokio thread, so it must not read the environment.
pub type SocketPathSource = Arc<dyn Fn() -> Result<PathBuf, String> + Send + Sync>;

/// Makes the worker write MessagePack, the only format the client reads.
pub(super) const MESSAGE_PACK_ENV: [(&str, &str); 2] = [
    ("NX_NATIVE_EXPERIMENT", "true"),
    ("NX_USE_BINARY_SERIALIZER", "true"),
];

/// macOS cannot open a close-on-exec pipe in one step, so a worker forked while
/// another starts can inherit the pipe that start waits on until it closes.
static SPAWNING: Mutex<()> = Mutex::new(());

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
#[derive(Clone)]
struct NextWorker {
    env: HashMap<String, String>,
    socket_path: SocketPathSource,
}

pub struct Traced<'a> {
    pub tracer: &'a Tracer,
    pub log: &'a TraceLog,
    /// Set for the worker, which would otherwise start processes to read them.
    pub values: HashMap<String, String>,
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

    /// With `traced`, the worker logs what it reads and starts with the values given.
    pub fn spawn(&self, traced: Option<Traced>) -> Result<WorkerProcess, LaunchError> {
        let NextWorker { env, socket_path } = lock(&self.next).clone();
        let socket_path = socket_path().map_err(LaunchError::SocketPath)?;
        let mut command = self.command(&socket_path, env, traced)?;
        let mut child = {
            let _turn = cfg!(target_os = "macos").then(|| lock(&SPAWNING));
            command.spawn().map_err(LaunchError::Spawn)?
        };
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

    fn command(
        &self,
        socket_path: &Path,
        mut env: HashMap<String, String>,
        traced: Option<Traced>,
    ) -> Result<tokio::process::Command, LaunchError> {
        let (before, after) = self.args.split_at(self.socket_arg.min(self.args.len()));
        let mut args: Vec<OsString> = before.iter().map(OsString::from).collect();
        args.push(socket_path.into());
        args.extend(after.iter().map(OsString::from));
        let mut program = OsString::from(&self.program);
        if let Some(Traced {
            tracer,
            log,
            values,
        }) = traced
        {
            env.extend(values);
            (program, args) = tracer
                .wrap(&self.program, args, &mut env, log)
                .map_err(LaunchError::Spawn)?;
        }
        let mut command = tokio::process::Command::new(program);
        command
            .args(args)
            .env_clear()
            .envs(env)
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
        Ok(command)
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

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;
    use std::time::{Duration, Instant};

    #[tokio::test(flavor = "multi_thread", worker_threads = 10)]
    async fn a_start_does_not_wait_for_another_worker_to_exit() {
        let lifetime = Duration::from_secs(5);
        let launcher = Arc::new(IsolatedPluginLauncher::new(
            "/bin/sleep".into(),
            vec![],
            0,
            "/".into(),
            Arc::new(move || Ok(lifetime.as_secs().to_string().into())),
            HashMap::new(),
        ));

        let starts: Vec<_> = (0..10)
            .map(|_| {
                let launcher = launcher.clone();
                tokio::spawn(async move {
                    let mut slowest = Duration::ZERO;
                    let mut workers = vec![];
                    for _ in 0..60 {
                        let started = Instant::now();
                        workers.push(launcher.spawn(None).ok().unwrap().kill);
                        slowest = slowest.max(started.elapsed());
                    }
                    (slowest, workers)
                })
            })
            .collect();

        // Killing a worker frees the starts waiting on it, so all start first.
        let mut slowest = Duration::ZERO;
        let mut workers = vec![];
        for start in starts {
            let (slowest_here, started) = start.await.unwrap();
            slowest = slowest.max(slowest_here);
            workers.extend(started);
        }
        for worker in workers {
            let _ = worker.send(());
        }
        assert!(slowest < lifetime / 2, "a start took {slowest:?}");
    }
}
