//! Runs the `nx:run-commands` tasks the host planned for a plain child
//! process, as `SeriallyRunningTasks` over `RunningNodeProcess` does.

use std::cell::Cell;
use std::collections::{HashMap, HashSet};
use std::io::Read;
#[cfg(unix)]
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::process::{Command, ExitStatus, Stdio};
use std::rc::Rc;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use napi::Either;
use serde::Deserialize;
use tokio::sync::{mpsc, oneshot, watch};

use crate::native::profiler;
use crate::native::pseudo_terminal::process_killer::{
    kill_process_tree_graceful, kill_process_tree_internal,
};
use crate::native::pseudo_terminal::pseudo_terminal::{
    PseudoTerminal, PseudoTerminalOptions, PtyOutput,
};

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
    /// A lone command run on a pty shown in the TUI, as
    /// `runSingleCommandWithPseudoTerminal` runs it
    #[serde(default)]
    pub pty: bool,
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

enum Event {
    Chunk(Vec<u8>, bool),
    Exited(std::io::Result<ExitStatus>),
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

/// Decodes what is complete, keeping a split character for the next chunk
fn decode(pending: &mut Vec<u8>, bytes: Vec<u8>) -> String {
    pending.extend(bytes);
    let complete = match std::str::from_utf8(pending) {
        Ok(_) => pending.len(),
        Err(e) if e.error_len().is_none() => e.valid_up_to(),
        Err(_) => pending.len(),
    };
    let rest = pending.split_off(complete);
    let text = String::from_utf8_lossy(pending).into_owned();
    *pending = rest;
    text
}

fn read_into(mut pipe: impl Read + Send + 'static, stderr: bool, tx: mpsc::UnboundedSender<Event>) {
    std::thread::spawn(move || {
        let mut buf = vec![0u8; 64 * 1024];
        loop {
            match pipe.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    if tx.send(Event::Chunk(buf[..n].to_vec(), stderr)).is_err() {
                        break;
                    }
                }
            }
        }
    });
}

impl Orchestrator {
    pub(super) async fn run_planned(
        &self,
        task: TaskIdx,
        plan: CommandsPlan,
    ) -> anyhow::Result<RunOutcome> {
        let handle = Rc::new(SpawnedTask {
            pid: Cell::new(None),
            killed: Cell::new(false),
            done: watch::Sender::new(false),
        });
        self.st().spawned.insert(task, Rc::clone(&handle));
        let outcome = self.run_commands(task, &plan, &handle).await;
        self.st().spawned.remove(&task);
        handle.done.send_replace(true);
        outcome
    }

    async fn run_commands(
        &self,
        task: TaskIdx,
        plan: &CommandsPlan,
        handle: &SpawnedTask,
    ) -> anyhow::Result<RunOutcome> {
        let id = self.id(task);
        let calls = self.calls();
        let mut output = String::new();
        if plan.pty {
            let code = self.run_pty_command(&id, plan, handle, &mut output).await?;
            return Ok(RunOutcome {
                code,
                terminal_output: output,
            });
        }
        let mut code = 0;
        for (command, header) in plan.commands.iter().zip(&plan.headers) {
            if handle.killed.get() {
                code = 143;
                break;
            }
            output.push_str(header);
            if plan.stream_output {
                calls.write_task_output(header, false).await?;
            }
            code = self
                .run_command(&id, command, plan, handle, &mut output)
                .await?;
            if code != 0 {
                let warning =
                    format!("Warning: command \"{command}\" exited with non-zero status code");
                if plan.stream_output {
                    calls.write_task_output(&warning, true).await?;
                }
                output.push_str(&warning);
                if plan.parallel {
                    code = 1;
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
        let mut sh = Command::new("/bin/sh");
        // Detached, as `RunningNodeProcess` spawns it
        #[cfg(unix)]
        sh.process_group(0);
        let spawned = sh
            .arg("-c")
            .arg(command)
            .current_dir(&plan.cwd)
            .env_clear()
            .envs(&plan.env)
            .stdin(Stdio::inherit())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn();
        profiler::record("orchestrator:spawn", spawn_start);
        let mut child = match spawned {
            Ok(child) => child,
            Err(e) => {
                let message = format!("Error: spawn /bin/sh {e}");
                if plan.stream_output {
                    calls.write_task_output(&message, true).await?;
                }
                output.push_str(&message);
                return Ok(1);
            }
        };
        let pid = child.id();
        handle.pid.set(Some(pid));
        self.live_pids().lock().unwrap().insert(pid);

        let (tx, mut rx) = mpsc::unbounded_channel();
        read_into(
            child.stdout.take().expect("piped stdout"),
            false,
            tx.clone(),
        );
        read_into(child.stderr.take().expect("piped stderr"), true, tx);
        let (exit_tx, mut exit_rx) = oneshot::channel();
        std::thread::spawn(move || {
            let _ = exit_tx.send(child.wait());
        });
        if let Some(task_processes) = &self.config.task_processes {
            task_processes.register_task_process(id.to_string(), pid as i32);
        }
        if self.config.notify_task_pids {
            calls.task_process_started(id, pid).await?;
        }

        let mut pending = [Vec::new(), Vec::new()];
        let mut on_chunk = async |event: Event, output: &mut String| -> anyhow::Result<()> {
            if let Event::Chunk(bytes, stderr) = event {
                let text = decode(&mut pending[stderr as usize], bytes);
                if !text.is_empty() {
                    if plan.stream_output {
                        calls.write_task_output(&text, stderr).await?;
                    }
                    output.push_str(&text);
                }
            }
            Ok(())
        };

        let status = loop {
            tokio::select! {
                biased;
                Some(event) = rx.recv() => on_chunk(event, output).await?,
                status = &mut exit_rx => break Event::Exited(
                    status.unwrap_or_else(|_| Err(std::io::Error::other("the child was lost")))
                ),
            }
        };
        handle.pid.set(None);
        self.live_pids().lock().unwrap().remove(&pid);

        let drain = tokio::time::sleep(DRAIN_AFTER_EXIT);
        tokio::pin!(drain);
        loop {
            tokio::select! {
                biased;
                event = rx.recv() => match event {
                    Some(event) => on_chunk(event, output).await?,
                    None => break,
                },
                _ = &mut drain => break,
            }
        }
        for (stderr, rest) in pending.iter().enumerate() {
            if !rest.is_empty() {
                let text = String::from_utf8_lossy(rest).into_owned();
                if plan.stream_output {
                    calls.write_task_output(&text, stderr == 1).await?;
                }
                output.push_str(&text);
            }
        }

        Ok(match status {
            Event::Exited(Ok(status)) => signal_to_code(&status),
            _ => 1,
        })
    }

    async fn run_pty_command(
        &self,
        id: &str,
        plan: &CommandsPlan,
        handle: &SpawnedTask,
        output: &mut String,
    ) -> anyhow::Result<i32> {
        if handle.killed.get() {
            return Ok(143);
        }
        let spawn_start = profiler::start();
        let (command, cwd, env, quiet) = (
            plan.commands[0].clone(),
            plan.cwd.clone(),
            plan.env.clone(),
            !plan.stream_output,
        );
        // Opening a pty costs ~1ms: off this thread, so tasks start in parallel
        let spawned = tokio::task::spawn_blocking(move || {
            let mut terminal = PseudoTerminal::new(PseudoTerminalOptions::default())?;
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
        // Held until the command exits
        let (_terminal, (pty_handles, pid, output_rx, exit_rx)) = match spawned {
            Ok(spawned) => spawned,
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
    use super::{decode, message_to_code};

    #[test]
    fn message_to_code_reads_portable_pty_exit_messages() {
        assert_eq!(message_to_code("Success"), 0);
        assert_eq!(message_to_code("Exited with code 3"), 3);
        assert_eq!(message_to_code("Terminated by Terminated"), 143);
        assert_eq!(message_to_code("Terminated by Interrupt"), 130);
        assert_eq!(message_to_code("Terminated by Segmentation fault"), 128);
        assert_eq!(message_to_code("garbage"), 1);
    }

    #[test]
    fn decode_keeps_a_split_character_for_the_next_chunk() {
        let mut pending = Vec::new();
        assert_eq!(decode(&mut pending, b"caf\xc3".to_vec()), "caf");
        assert_eq!(decode(&mut pending, b"\xa9!".to_vec()), "é!");
        assert!(pending.is_empty());
    }

    #[test]
    fn decode_replaces_invalid_bytes() {
        let mut pending = Vec::new();
        assert_eq!(decode(&mut pending, b"a\xffb".to_vec()), "a\u{fffd}b");
    }
}
