//! Runs the `nx:run-commands` tasks the host planned for a plain child
//! process, as `SeriallyRunningTasks` over `RunningNodeProcess` does.

use std::cell::Cell;
use std::collections::{HashMap, HashSet};
#[cfg(unix)]
use std::os::unix::process::ExitStatusExt;
use std::process::{ExitStatus, Stdio};
use std::rc::Rc;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use napi::Either;
use serde::Deserialize;
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::sync::{mpsc, watch};

use crate::native::profiler;
use crate::native::pseudo_terminal::process_killer::{
    kill_process_tree_graceful, kill_process_tree_internal,
};
use crate::native::pseudo_terminal::pseudo_terminal::{
    PseudoTerminal, PseudoTerminalOptions, PtyOutput,
};
use crate::native::pseudo_terminal::utf8_carry::Utf8Carry;

use super::super::graph::TaskIdx;
use super::super::host::RunOutcome;
use super::Orchestrator;

/// Matches `whenStdioClosed`: a descendant can hold the pipes open
const DRAIN_AFTER_EXIT: Duration = Duration::from_secs(1);
/// Matches `RunningNodeProcess.kill`'s wait for the streams to close
const CLOSE_AFTER_KILL: Duration = Duration::from_secs(1);

#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CommandsPlan {
    pub commands: Vec<String>,
    /// The `> command` line printed before each command
    pub headers: Vec<String>,
    pub cwd: String,
    pub env: HashMap<String, String>,
    pub stream_output: bool,
    /// `ParallelRunningTasks` reports any failure as 1
    pub parallel: bool,
}

/// Pids of the children running, for a synchronous kill on process exit
pub type LivePids = Arc<Mutex<HashSet<u32>>>;

pub fn kill_live_pids(live: &LivePids) {
    let pids: Vec<u32> = live
        .lock()
        .map(|p| p.iter().copied().collect())
        .unwrap_or_default();
    for pid in pids {
        kill_process_tree_internal(pid as i32, None);
    }
}

pub(super) struct SpawnedTask {
    /// The command running now; cleared once it is reaped
    pid: Cell<Option<u32>>,
    killed: Cell<bool>,
    done: watch::Sender<bool>,
}

enum PtyEvent {
    Chunk(String),
    Exited(Option<String>),
}

/// `messageToCode`, for portable_pty's `ExitStatus` display
fn message_to_code(message: &str) -> i32 {
    if let Some(signal) = message.strip_prefix("Terminated by ") {
        let signal = signal.trim();
        for (name, code) in [
            ("Hangup", 129),
            ("Interrupt", 130),
            ("Quit", 131),
            ("Abort", 134),
            ("Killed", 137),
            ("Terminated", 143),
        ] {
            if signal.starts_with(name) {
                return code;
            }
        }
        128
    } else if let Some(code) = message.strip_prefix("Exited with code ") {
        code.trim().parse().unwrap_or(1)
    } else if message == "Success" {
        0
    } else {
        1
    }
}

fn signal_to_code(status: &ExitStatus) -> i32 {
    if let Some(code) = status.code() {
        return code;
    }
    #[cfg(not(unix))]
    return 128;
    #[cfg(unix)]
    match status.signal() {
        Some(1) => 129,
        Some(2) => 130,
        Some(3) => 131,
        Some(15) => 143,
        _ => 128,
    }
}

/// One of a child's output pipes, until it closes
struct Pipe<R> {
    reader: Option<R>,
    carry: Utf8Carry,
    buf: Vec<u8>,
}

impl<R: AsyncRead + Unpin> Pipe<R> {
    fn new(reader: Option<R>) -> Self {
        Self {
            reader,
            carry: Utf8Carry::default(),
            buf: vec![0u8; 64 * 1024],
        }
    }

    fn open(&self) -> bool {
        self.reader.is_some()
    }

    /// The next decoded text; closes the pipe at its end
    async fn read(&mut self) -> String {
        let Some(reader) = self.reader.as_mut() else {
            return String::new();
        };
        match reader.read(&mut self.buf).await {
            Ok(n) if n > 0 => self.carry.feed(&self.buf[..n]),
            _ => {
                self.reader = None;
                self.carry.flush()
            }
        }
    }
}

/// `runCommands`' choice: `usePty` is `tuiEnabled || isLastTask`, and
/// commands that run in parallel never get one
fn uses_pty(
    pty_supported: bool,
    tui_enabled: bool,
    is_last_task: bool,
    plan: &CommandsPlan,
) -> bool {
    pty_supported && (tui_enabled || is_last_task) && !(plan.parallel && plan.commands.len() > 1)
}

/// `/bin/sh -c`, as `RunningNodeProcess` spawns it with `shell` and `detached`
fn plain_command(command: &str, plan: &CommandsPlan) -> tokio::process::Command {
    let mut sh = tokio::process::Command::new("/bin/sh");
    sh.arg("-c")
        .arg(command)
        .current_dir(&plan.cwd)
        .env_clear()
        .envs(&plan.env)
        .stdin(Stdio::inherit())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    // A session of its own, so reading the inherited terminal can't stop it
    // with SIGTTIN
    #[cfg(unix)]
    unsafe {
        sh.pre_exec(|| {
            nix::unistd::setsid().map_err(std::io::Error::from)?;
            inherit_stdin();
            Ok(())
        });
    }
    sh
}

/// What libuv's spawn does to an inherited stdin: `uv_tty_init` reopens a
/// terminal close-on-exec and non-blocking, and the child needs neither
#[cfg(unix)]
fn inherit_stdin() {
    use nix::fcntl::{FcntlArg, FdFlag, OFlag, fcntl};
    // SAFETY: fd 0 is only borrowed; a closed one fails each call
    let stdin = unsafe { std::os::fd::BorrowedFd::borrow_raw(0) };
    let _ = fcntl(stdin, FcntlArg::F_SETFD(FdFlag::empty()));
    if let Ok(flags) = fcntl(stdin, FcntlArg::F_GETFL) {
        let blocking = OFlag::from_bits_truncate(flags) - OFlag::O_NONBLOCK;
        let _ = fcntl(stdin, FcntlArg::F_SETFL(blocking));
    }
}

impl Orchestrator {
    pub(super) async fn run_planned(
        &self,
        task: TaskIdx,
        plan: CommandsPlan,
        is_last_task: bool,
    ) -> anyhow::Result<RunOutcome> {
        let handle = Rc::new(SpawnedTask {
            pid: Cell::new(None),
            killed: Cell::new(false),
            done: watch::Sender::new(false),
        });
        self.st().spawned.insert(task, Rc::clone(&handle));
        let pty = uses_pty(
            self.config.pty_supported,
            self.config.tui_enabled,
            is_last_task,
            &plan,
        );
        let outcome = self.run_commands(task, &plan, pty, &handle).await;
        self.st().spawned.remove(&task);
        handle.done.send_replace(true);
        outcome
    }

    /// `SeriallyRunningTasks`, or a lone command on a pty as
    /// `runSingleCommandWithPseudoTerminal` runs it
    async fn run_commands(
        &self,
        task: TaskIdx,
        plan: &CommandsPlan,
        pty: bool,
        handle: &SpawnedTask,
    ) -> anyhow::Result<RunOutcome> {
        let id = self.id(task);
        let lone_pty = pty && plan.commands.len() == 1;
        let mut output = String::new();
        // One terminal for all of the task's commands, so the TUI keeps them all
        let mut terminal = None;
        let mut code = 0;
        for (command, header) in plan.commands.iter().zip(&plan.headers) {
            if handle.killed.get() {
                code = 143;
                break;
            }
            code = if pty {
                self.run_pty_command(&id, command, plan, &mut terminal, handle, &mut output)
                    .await?
            } else {
                self.emit(header, false, plan, &mut output).await?;
                self.run_command(&id, command, plan, handle, &mut output)
                    .await?
            };
            if code != 0 {
                if !lone_pty {
                    let warning =
                        format!("Warning: command \"{command}\" exited with non-zero status code");
                    self.emit(&warning, true, plan, &mut output).await?;
                    if plan.parallel {
                        code = 1;
                    }
                }
                break;
            }
        }
        Ok(RunOutcome {
            code,
            terminal_output: output,
        })
    }

    async fn run_command(
        &self,
        id: &str,
        command: &str,
        plan: &CommandsPlan,
        handle: &SpawnedTask,
        output: &mut String,
    ) -> anyhow::Result<i32> {
        let calls = self.calls();
        let spawn_start = profiler::start();
        let spawned = plain_command(command, plan).spawn();
        profiler::record("orchestrator:spawn", spawn_start);
        let mut child = match spawned {
            Ok(child) => child,
            Err(e) => {
                let message = format!("Error: spawn /bin/sh {e}");
                self.emit(&message, true, plan, output).await?;
                return Ok(1);
            }
        };
        let pid = child.id().expect("a child not yet waited on has a pid");
        handle.pid.set(Some(pid));
        self.live_pids().lock().unwrap().insert(pid);
        if let Some(task_processes) = &self.config.task_processes {
            task_processes.register_task_process(id.to_string(), pid as i32);
        }
        if self.config.notify_task_pids {
            calls.task_process_started(id, pid).await?;
        }

        let mut stdout = Pipe::new(child.stdout.take());
        let mut stderr = Pipe::new(child.stderr.take());
        let status = loop {
            tokio::select! {
                biased;
                text = stdout.read(), if stdout.open() => self.emit(&text, false, plan, output).await?,
                text = stderr.read(), if stderr.open() => self.emit(&text, true, plan, output).await?,
                status = child.wait() => {
                    // Reaped: its pid may be reused from here on
                    handle.pid.set(None);
                    self.live_pids().lock().unwrap().remove(&pid);
                    break status;
                }
            }
        };

        let drain = tokio::time::sleep(DRAIN_AFTER_EXIT);
        tokio::pin!(drain);
        while stdout.open() || stderr.open() {
            tokio::select! {
                biased;
                text = stdout.read(), if stdout.open() => self.emit(&text, false, plan, output).await?,
                text = stderr.read(), if stderr.open() => self.emit(&text, true, plan, output).await?,
                _ = &mut drain => break,
            }
        }
        // A descendant still holds a pipe: keep what arrived
        self.emit(&stdout.carry.flush(), false, plan, output)
            .await?;
        self.emit(&stderr.carry.flush(), true, plan, output).await?;

        Ok(status.map_or(1, |status| signal_to_code(&status)))
    }

    async fn emit(
        &self,
        text: &str,
        stderr: bool,
        plan: &CommandsPlan,
        output: &mut String,
    ) -> anyhow::Result<()> {
        if text.is_empty() {
            return Ok(());
        }
        if plan.stream_output {
            self.calls().write_task_output(text, stderr).await?;
        }
        output.push_str(text);
        Ok(())
    }

    async fn run_pty_command(
        &self,
        id: &str,
        command: &str,
        plan: &CommandsPlan,
        terminal: &mut Option<PseudoTerminal>,
        handle: &SpawnedTask,
        output: &mut String,
    ) -> anyhow::Result<i32> {
        if handle.killed.get() {
            return Ok(143);
        }
        let spawn_start = profiler::start();
        let (command, cwd, env, quiet) = (
            command.to_string(),
            plan.cwd.clone(),
            plan.env.clone(),
            !plan.stream_output,
        );
        let opened = terminal.take();
        // Opening a pty costs ~1ms: off this thread, so tasks start in parallel
        let spawned = tokio::task::spawn_blocking(move || {
            let mut terminal = match opened {
                Some(terminal) => terminal,
                None => PseudoTerminal::new(PseudoTerminalOptions::default())?,
            };
            let child = terminal.run_command(
                command,
                Some(cwd),
                Some(env),
                None,
                Some(quiet),
                None,
                None,
            )?;
            napi::Result::Ok((terminal, child.parts()))
        })
        .await
        .map_err(anyhow::Error::from)
        .and_then(|r| r.map_err(anyhow::Error::from));
        profiler::record("orchestrator:spawn", spawn_start);
        let (pty_handles, pid, output_rx, exit_rx) = match spawned {
            Ok((opened, parts)) => {
                // Held until the task's last command exits
                *terminal = Some(opened);
                parts
            }
            Err(e) => {
                output.push_str(&e.to_string());
                return Ok(1);
            }
        };
        let pid = pid as u32;
        handle.pid.set(Some(pid));
        self.live_pids().lock().unwrap().insert(pid);
        // A kill that came while the pty opened found no pid to signal
        if handle.killed.get() {
            kill_process_tree_graceful(pid as i32, Some(Either::A("SIGTERM".into())), None).await;
        }
        if let Some(tui) = &self.config.tui {
            tui.register_running_pty_task(id.to_string(), &pty_handles);
        }
        if let Some(task_processes) = &self.config.task_processes {
            task_processes.register_task_process(id.to_string(), pid as i32);
        }
        if self.config.notify_task_pids {
            self.calls().task_process_started(id, pid).await?;
        }

        // The exit message follows the reader's last chunk
        let (tx, mut rx) = mpsc::unbounded_channel();
        std::thread::spawn(move || {
            let exit = exit_rx.recv().ok();
            for chunk in output_rx.try_iter() {
                let (PtyOutput::Process(text) | PtyOutput::CommandHeader(text)) = chunk;
                let _ = tx.send(PtyEvent::Chunk(text));
            }
            let _ = tx.send(PtyEvent::Exited(exit));
        });
        let code = loop {
            match rx.recv().await {
                Some(PtyEvent::Chunk(text)) => output.push_str(&text),
                Some(PtyEvent::Exited(message)) => {
                    break message.as_deref().map_or(1, message_to_code);
                }
                None => break 1,
            }
        };
        handle.pid.set(None);
        self.live_pids().lock().unwrap().remove(&pid);
        Ok(code)
    }

    /// `RunningNodeProcess.kill`: SIGTERM the tree, then wait briefly for the end
    pub(super) async fn kill_spawned(&self, task: TaskIdx) -> bool {
        let Some(handle) = self.st.borrow().spawned.get(&task).cloned() else {
            return false;
        };
        handle.killed.set(true);
        if let Some(pid) = handle.pid.get() {
            kill_process_tree_graceful(pid as i32, Some(Either::A("SIGTERM".into())), None).await;
        }
        let mut done = handle.done.subscribe();
        let _ = tokio::time::timeout(CLOSE_AFTER_KILL, done.wait_for(|done| *done)).await;
        true
    }
}

#[cfg(test)]
mod tests {
    use super::{CommandsPlan, message_to_code, plain_command, uses_pty};

    fn plan(commands: usize, parallel: bool) -> CommandsPlan {
        CommandsPlan {
            commands: vec!["true".into(); commands],
            headers: vec![String::new(); commands],
            cwd: std::env::temp_dir().to_string_lossy().into_owned(),
            env: Default::default(),
            stream_output: false,
            parallel,
        }
    }

    #[test]
    fn a_pty_runs_commands_in_the_tui_or_the_last_task_when_one_is_supported() {
        assert!(uses_pty(true, true, false, &plan(1, false)));
        assert!(uses_pty(true, false, true, &plan(1, false)));
        assert!(!uses_pty(true, false, false, &plan(1, false)));
        assert!(!uses_pty(false, true, true, &plan(1, false)));
    }

    #[test]
    fn a_pty_runs_serial_commands_and_a_lone_parallel_one_but_not_parallel_commands() {
        assert!(uses_pty(true, true, false, &plan(2, false)));
        assert!(uses_pty(true, true, false, &plan(1, true)));
        assert!(!uses_pty(true, true, false, &plan(2, true)));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_plain_command_runs_in_a_session_of_its_own() {
        let mut child = plain_command("sleep 1", &plan(0, false)).spawn().unwrap();
        let pid = nix::unistd::Pid::from_raw(child.id().unwrap() as i32);
        let session = nix::unistd::getsid(Some(pid));
        child.kill().await.unwrap();
        assert_eq!(session, Ok(pid));
    }

    /// As after `uv_tty_init` reopens a terminal stdin
    #[cfg(unix)]
    #[tokio::test]
    async fn a_plain_command_reads_a_close_on_exec_non_blocking_stdin() {
        use nix::fcntl::{FcntlArg, FdFlag, OFlag, fcntl};
        use std::os::fd::BorrowedFd;
        let stdin = unsafe { BorrowedFd::borrow_raw(0) };
        let (Ok(fd_flags), Ok(fl_flags)) = (
            fcntl(stdin, FcntlArg::F_GETFD),
            fcntl(stdin, FcntlArg::F_GETFL),
        ) else {
            return;
        };
        let (fd_flags, fl_flags) = (
            FdFlag::from_bits_truncate(fd_flags),
            OFlag::from_bits_truncate(fl_flags),
        );
        fcntl(stdin, FcntlArg::F_SETFD(fd_flags | FdFlag::FD_CLOEXEC)).unwrap();
        fcntl(stdin, FcntlArg::F_SETFL(fl_flags | OFlag::O_NONBLOCK)).unwrap();
        let script =
            r#"python3 -c 'import fcntl, os; exit(fcntl.fcntl(0, fcntl.F_GETFL) & os.O_NONBLOCK)'"#;
        let mut command = plain_command(script, &plan(0, false));
        command.env("PATH", std::env::var("PATH").unwrap_or_default());
        let status = command.status().await;
        fcntl(stdin, FcntlArg::F_SETFD(fd_flags)).unwrap();
        fcntl(stdin, FcntlArg::F_SETFL(fl_flags)).unwrap();
        assert!(status.unwrap().success());
    }

    #[test]
    fn message_to_code_reads_portable_pty_exit_messages() {
        assert_eq!(message_to_code("Success"), 0);
        assert_eq!(message_to_code("Exited with code 3"), 3);
        assert_eq!(message_to_code("Terminated by Terminated"), 143);
        assert_eq!(message_to_code("Terminated by Interrupt"), 130);
        assert_eq!(message_to_code("Terminated by Segmentation fault"), 128);
        assert_eq!(message_to_code("garbage"), 1);
    }
}
