//! Starts a plain child as libuv does on Windows: stdin inherited, output
//! piped or Nx's own. `spawn` is `RunningNodeProcess`'s `shell: true`, which
//! Node runs as `cmd.exe /d /s /c "command"`.

use std::collections::HashMap;
use std::io;
use std::process::ExitStatus;

use tokio::io::AsyncRead;
use tokio::sync::oneshot;

use super::create_process::{self, Process, Spawn, Spawned};
use super::windows_args::append_arg;

pub(in crate::native::tasks::orchestrator) struct PlainChild {
    pub pid: u32,
    process: Process,
    stdout: Option<Output>,
    stderr: Option<Output>,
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
pub(in crate::native::tasks::orchestrator) type Output = Box<dyn AsyncRead + Unpin + Send>;

/// A child's exit. Its process handle, held until [`Exit::reap`], keeps its
/// pid from reuse.
pub(in crate::native::tasks::orchestrator) struct Exit(Waited);

enum Waited {
    Running(oneshot::Receiver<(io::Result<ExitStatus>, Option<Process>)>),
    Exited(io::Result<ExitStatus>, Option<Process>),
    Reaped,
}

/// Nx's stdin, which every child inherits
pub(in crate::native::tasks::orchestrator) struct InheritedStdin;

pub(in crate::native::tasks::orchestrator) fn inherited_stdin() -> InheritedStdin {
    InheritedStdin
}

/// The shell Node's `shell: true` runs
pub(in crate::native::tasks::orchestrator) fn shell() -> String {
    std::env::var("ComSpec")
        .ok()
        .filter(|shell| !shell.is_empty())
        .unwrap_or_else(|| "cmd.exe".into())
}

/// With `windowsHide`, as run-commands spawns
pub(in crate::native::tasks::orchestrator) fn spawn(
    command: &str,
    cwd: &str,
    env: &HashMap<String, String>,
    _stdin: InheritedStdin,
) -> io::Result<PlainChild> {
    let shell = shell();
    let mut command_line = String::new();
    append_arg(&mut command_line, &shell, true);
    // As Node: cmd.exe takes the command verbatim, any other shell `-c`
    if is_cmd(&shell) {
        command_line.push_str(&format!(" /d /s /c \"{command}\""));
    } else {
        command_line.push_str(" -c ");
        append_arg(&mut command_line, command, false);
    }
    start(Spawn {
        application: application(&shell),
        command_line,
        cwd,
        env,
        inherit_output: false,
        hide: true,
    })
}

pub(super) fn spawn_with(launch: Launch) -> io::Result<PlainChild> {
    let Some(program) = launch.argv.first() else {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "no program"));
    };
    if program.contains('"') {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "a program path cannot hold a quote",
        ));
    }
    let mut command_line = String::new();
    for (i, arg) in launch.argv.iter().enumerate() {
        if i > 0 {
            command_line.push(' ');
        }
        append_arg(&mut command_line, arg, i == 0);
    }
    start(Spawn {
        application: application(program),
        command_line,
        cwd: launch.cwd,
        env: launch.env,
        inherit_output: launch.inherit_output,
        hide: false,
    })
}

/// A full path is started as it is; anything else `CreateProcessW` looks up
fn application(program: &str) -> Option<&str> {
    let bytes = program.as_bytes();
    let drive = bytes.len() > 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':';
    (drive && matches!(bytes[2], b'\\' | b'/') || program.starts_with("\\\\")).then_some(program)
}

fn start(spawn: Spawn) -> io::Result<PlainChild> {
    let env = super::super::core::task_env::windows_env(spawn.env);
    let Spawned {
        pid,
        process,
        stdout,
        stderr,
    } = create_process::spawn(Spawn { env: &env, ..spawn })?;
    let output = |file: Option<std::fs::File>| {
        file.map(|f| Box::new(tokio::fs::File::from_std(f)) as Output)
    };
    Ok(PlainChild {
        pid,
        process,
        stdout: output(stdout),
        stderr: output(stderr),
    })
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
        self,
        forget: impl FnOnce() + Send + 'static,
    ) -> (Option<Output>, Option<Output>, Exit) {
        let (exited_tx, exited) = oneshot::channel();
        let process = self.process;
        tokio::spawn(async move {
            let (status, process) = process.wait().await;
            // Nothing waits for it any more
            if let Err((_, process)) = exited_tx.send((status, process)) {
                forget();
                drop(process);
            }
        });
        (self.stdout, self.stderr, Exit(Waited::Running(exited)))
    }
}

impl Exit {
    /// Resolves once the child exits. Its pid stays taken until [`Exit::reap`].
    pub async fn exited(&mut self) {
        if let Waited::Running(exited) = &mut self.0 {
            self.0 = match exited.await {
                Ok((status, process)) => Waited::Exited(status, process),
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
