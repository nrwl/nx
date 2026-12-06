//! Starts a plain child as libuv does on Windows: stdin inherited, output
//! piped or Nx's own. `spawn` is `RunningNodeProcess`'s `shell: true`, which
//! Node runs as `cmd.exe /d /s /c "command"`.

use std::collections::HashMap;
use std::io;
use std::os::windows::process::CommandExt;
use std::process::{Command, ExitStatus, Stdio};

use tokio::io::AsyncRead;
use tokio::process::Child;
use tokio::sync::oneshot;

pub(super) struct PlainChild {
    pub pid: u32,
    process: Child,
}

/// What a child runs and how it starts
pub(super) struct Launch<'a> {
    pub argv: &'a [String],
    pub cwd: &'a str,
    pub env: &'a HashMap<String, String>,
    /// Nx's own stdout and stderr in place of pipes, as Node's `inherit` gives
    pub inherit_output: bool,
}

/// A child's output pipe
pub(super) type Output = Box<dyn AsyncRead + Unpin + Send>;

/// A child's exit. Its process handle, held until [`Exit::reap`], keeps its
/// pid from reuse.
pub(super) struct Exit(Waited);

enum Waited {
    Running(oneshot::Receiver<(io::Result<ExitStatus>, Child)>),
    Exited(io::Result<ExitStatus>, Option<Box<Child>>),
    Reaped,
}

pub(super) fn inherited_stdin() -> Stdio {
    Stdio::inherit()
}

/// The shell Node's `shell: true` runs
pub(super) fn shell() -> String {
    std::env::var("ComSpec")
        .ok()
        .filter(|shell| !shell.is_empty())
        .unwrap_or_else(|| "cmd.exe".into())
}

pub(super) fn spawn(
    command: &str,
    cwd: &str,
    env: &HashMap<String, String>,
    stdin: Stdio,
) -> io::Result<PlainChild> {
    let shell = shell();
    let mut cmd = Command::new(&shell);
    // As Node: cmd.exe takes the command verbatim, any other shell `-c`
    if is_cmd(&shell) {
        cmd.raw_arg(format!("/d /s /c \"{command}\""));
    } else {
        cmd.args(["-c", command]);
    }
    start(cmd, cwd, env, stdin, false)
}

pub(super) fn spawn_with(launch: Launch) -> io::Result<PlainChild> {
    let Some((program, args)) = launch.argv.split_first() else {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "no program"));
    };
    let mut cmd = Command::new(program);
    cmd.args(args);
    let stdin = inherited_stdin();
    start(cmd, launch.cwd, launch.env, stdin, launch.inherit_output)
}

fn start(
    mut cmd: Command,
    cwd: &str,
    env: &HashMap<String, String>,
    stdin: Stdio,
    inherit_output: bool,
) -> io::Result<PlainChild> {
    let output = || {
        if inherit_output {
            Stdio::inherit()
        } else {
            Stdio::piped()
        }
    };
    cmd.current_dir(cwd)
        .env_clear()
        .envs(super::task_env::windows_env(env))
        .stdin(stdin)
        .stdout(output())
        .stderr(output());
    let process = tokio::process::Command::from(cmd).spawn()?;
    // tokio forgets the pid only once it sees the exit
    let pid = process.id().unwrap_or_default();
    Ok(PlainChild { pid, process })
}

/// Node's `/^(?:.*\\)?cmd(?:\.exe)?$/i`
fn is_cmd(shell: &str) -> bool {
    let name = shell.rsplit('\\').next().unwrap_or(shell);
    name.eq_ignore_ascii_case("cmd") || name.eq_ignore_ascii_case("cmd.exe")
}

impl PlainChild {
    /// Its output, and its exit. `forget` runs if the exit is dropped before
    /// the child exits, before its handle frees the pid.
    pub fn watch(
        mut self,
        forget: impl FnOnce() + Send + 'static,
    ) -> (Option<Output>, Option<Output>, Exit) {
        let stdout = self
            .process
            .stdout
            .take()
            .map(|out| Box::new(out) as Output);
        let stderr = self
            .process
            .stderr
            .take()
            .map(|err| Box::new(err) as Output);
        let (exited_tx, exited) = oneshot::channel();
        let mut process = self.process;
        tokio::spawn(async move {
            let status = process.wait().await;
            // Nothing waits for it any more
            if let Err((_, process)) = exited_tx.send((status, process)) {
                forget();
                drop(process);
            }
        });
        (stdout, stderr, Exit(Waited::Running(exited)))
    }
}

impl Exit {
    /// Resolves once the child exits. Its pid stays taken until [`Exit::reap`].
    pub async fn exited(&mut self) {
        if let Waited::Running(exited) = &mut self.0 {
            self.0 = match exited.await {
                Ok((status, process)) => Waited::Exited(status, Some(Box::new(process))),
                Err(_) => Waited::Exited(Err(io::Error::other("its wait ended")), None),
            };
        }
    }

    pub fn reap(&mut self) -> io::Result<ExitStatus> {
        match std::mem::replace(&mut self.0, Waited::Reaped) {
            Waited::Exited(status, _process) => status,
            waited => {
                self.0 = waited;
                Err(io::Error::other("it has not exited"))
            }
        }
    }
}
