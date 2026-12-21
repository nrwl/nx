//! `PseudoTtyProcess`: a run-commands command or a forked executor on a
//! pseudo terminal.

use std::rc::Rc;
use std::time::Duration;

use napi::Either;
use tokio::sync::mpsc;

use super::spawned_task::Watched;
use super::{DRAIN_AFTER_EXIT, SpawnedTask, Stream, TaskLauncher};
use crate::native::profiler;
use crate::native::pseudo_terminal::child_process::ChildProcess;
use crate::native::pseudo_terminal::process_killer::kill_process_tree_graceful;
use crate::native::pseudo_terminal::pseudo_terminal::{
    PseudoTerminal, PseudoTerminalOptions, PtyOutput,
};
use crate::native::tasks::orchestrator::command_planning::{CommandsPlan, ForkPlan};
use crate::native::tasks::orchestrator::output::output_style::Prefixer;
use crate::native::terminal;
use nx_child_process::node_fork;

enum PtyEvent {
    Chunk { text: String, header: bool },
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

impl TaskLauncher {
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn run_pty_command(
        &self,
        id: &str,
        command: &str,
        plan: &CommandsPlan,
        prefixer: Option<&Rc<Prefixer>>,
        terminal: &mut Option<PseudoTerminal>,
        handle: &SpawnedTask,
        output: &mut String,
    ) -> anyhow::Result<i32> {
        if let Some(code) = handle.killed_code() {
            return Ok(code);
        }
        let _reading = self.reading();
        let (command, cwd, env, quiet, tty) = (
            command.to_string(),
            plan.cwd.clone(),
            plan.env.clone(),
            !plan.stream_output || prefixer.is_some(),
            plan.tty,
        );
        let start = move |terminal: &mut PseudoTerminal| {
            terminal.run_command(command, Some(cwd), Some(env), None, Some(quiet), tty, None)
        };
        let first = terminal.is_none();
        let Some((watched, mut rx)) = self
            .start_on_pty(id, terminal, handle, output, false, start)
            .await?
        else {
            return Ok(1);
        };
        let pid = watched.pid;
        if first {
            self.append_warnings(id, plan);
        }
        let mut last = String::new();
        let code = loop {
            match rx.recv().await {
                Some(PtyEvent::Chunk { text, header }) => {
                    if header {
                        handle.forward(&text, true);
                    } else {
                        handle.tap(&text);
                    }
                    // `writePrefixedLines`, as `runTask` writes a quiet pty's output
                    if let Some(prefixer) = prefixer {
                        self.emit(&text, false, Stream::Prefixed(prefixer), &mut String::new())
                            .await?;
                    }
                    output.push_str(&text);
                    last = text;
                }
                Some(PtyEvent::Exited(message)) => {
                    break message.as_deref().map_or(1, message_to_code);
                }
                None => break 1,
            }
        };
        self.finish_on_pty(pid, handle, quiet, &last).await?;
        Ok(code)
    }

    /// `forkProcessWithPseudoTerminal`: the executor's Node runs on the pty
    /// with its channel on fd 3, or on Windows behind `fork.js`, as JS's runs
    pub(super) async fn run_pty_fork(
        &self,
        id: &str,
        plan: &ForkPlan,
        handle: &SpawnedTask,
        output: &mut String,
    ) -> anyhow::Result<i32> {
        let _reading = self.reading();
        let (argv, cwd, quiet) = (plan.argv.clone(), plan.cwd.clone(), !plan.stream_output);
        let label = plan.command_label.clone().unwrap_or_default();
        #[cfg(unix)]
        let (messages, sender, start) = {
            use std::os::fd::AsFd;
            let (parent, child_end) = std::os::unix::net::UnixStream::pair()?;
            let (messages, sender) = node_fork::connect(parent)?;
            let env = node_fork::channel_env(&plan.env);
            let start = move |terminal: &mut PseudoTerminal| {
                terminal.run_with_fd3(&argv, cwd, env, quiet, label, child_end.as_fd())
            };
            (messages, sender, start)
        };
        #[cfg(windows)]
        let (messages, sender, start) = {
            let (messages, sender, env) = node_fork::channel(&plan.env)?;
            let env = nx_child_process::windows_env(&env);
            let start = move |terminal: &mut PseudoTerminal| {
                terminal.run_argv(&argv, cwd, env, quiet, label)
            };
            (messages, sender, start)
        };
        let mut terminal = None;
        let Some((watched, mut rx)) = self
            .start_on_pty(id, &mut terminal, handle, output, true, start)
            .await?
        else {
            return Ok(1);
        };
        let pid = watched.pid;

        let mut sender = sender;
        let message = &plan.message;
        // Sent while the output is read; kept, as closing the channel would
        // fail the child's `process.send`
        let sending = async move {
            let _ = sender.send(message).await;
            sender
        };
        tokio::pin!(sending);
        let mut _sender = None;
        let mut messages = messages;
        let mut last = String::new();
        let mut code = None;
        let drain = tokio::time::sleep(Duration::MAX);
        tokio::pin!(drain);
        while code.is_none() || messages.open() {
            tokio::select! {
                biased;
                event = rx.recv(), if code.is_none() => {
                    let exited = match event {
                        Some(PtyEvent::Chunk { text, header }) => {
                            if header {
                                handle.forward(&text, true);
                            } else {
                                handle.tap(&text);
                            }
                            output.push_str(&text);
                            last = text;
                            continue;
                        }
                        Some(PtyEvent::Exited(message)) => message.as_deref().map_or(1, message_to_code),
                        None => 1,
                    };
                    // The pty's wait thread reaped it: the pid is free for reuse
                    handle.pids.borrow_mut().remove(&pid);
                    self.live_pids().lock().unwrap().remove(&pid);
                    code = Some(exited);
                    // A descendant can hold the channel open
                    drain.as_mut().reset(tokio::time::Instant::now() + DRAIN_AFTER_EXIT);
                }
                message = messages.recv(), if messages.open() => match message {
                    Some(Ok(message)) => self.calls().send_to_parent(&message.json).await?,
                    // Node would throw
                    Some(Err(e)) => output.push_str(&format!(
                        "Error: the executor sent a message that is not JSON: {e}\n"
                    )),
                    None => {}
                },
                sent = &mut sending, if _sender.is_none() => _sender = Some(sent),
                _ = &mut drain, if code.is_some() => break,
            }
        }
        let code = code.unwrap_or(1);
        self.finish_on_pty(pid, handle, quiet, &last).await?;
        // Ctrl-C went to the pty, not to nx: nx follows the executor out
        if !self.config.tui_enabled && code > 128 {
            self.calls().exit_process(code).await?;
        }
        Ok(code)
    }

    /// Opens `terminal` if it isn't, starts a child on it off this thread
    /// and registers it. `None`, with the error in `output`, if it can't.
    async fn start_on_pty<'a>(
        &self,
        id: &str,
        terminal: &mut Option<PseudoTerminal>,
        handle: &'a SpawnedTask,
        output: &mut String,
        fork: bool,
        start: impl FnOnce(&mut PseudoTerminal) -> napi::Result<ChildProcess> + Send + 'static,
    ) -> anyhow::Result<Option<(Watched<'a>, mpsc::UnboundedReceiver<PtyEvent>)>> {
        let spawn_start = profiler::start();
        let opened = terminal.take();
        // Opening a pty costs ~1ms: off this thread, so tasks start in parallel
        let spawned = tokio::task::spawn_blocking(move || {
            // The pty writes fd 1 itself, after what Rust has queued
            terminal::flush();
            let mut terminal = match opened {
                Some(terminal) => terminal,
                None => PseudoTerminal::new(PseudoTerminalOptions::default())?,
            };
            let child = start(&mut terminal)?;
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
                let message = e.to_string();
                handle.tap(&message);
                output.push_str(&message);
                return Ok(None);
            }
        };
        let pid = pid as u32;
        let watched = handle.watch_pid(pid);
        self.live_pids().lock().unwrap().insert(pid, fork);
        // A kill that came while the pty opened found no pid to signal
        if let Some(signal) = handle.kill_signal()
            && !handle.first_signals([pid]).is_empty()
        {
            kill_process_tree_graceful(pid as i32, Some(Either::A(signal.into())), None).await;
        }
        if let Some(tui) = &self.config.tui {
            tui.register_running_pty_task(id.to_string(), &pty_handles);
        }
        if let Some(task_processes) = &self.config.task_processes {
            task_processes.register_task_process(id.to_string(), pid as i32);
        }
        handle.started.send_replace(true);
        self.task_process_started(id, pid).await?;

        // Chunks as they come, as `onOutput` reads them. The exit message
        // follows the reader's last chunk.
        let (tx, rx) = mpsc::unbounded_channel();
        let summary = self.config.tui.as_ref().and_then(|tui| tui.summary());
        let task_id = id.to_string();
        std::thread::spawn(move || {
            let send = |chunk| {
                let (text, header) = match chunk {
                    PtyOutput::Process(text) => (text, false),
                    PtyOutput::CommandHeader(text) => (text, true),
                };
                if let Some(summary) = &summary {
                    summary.output(&task_id, &text);
                }
                let _ = tx.send(PtyEvent::Chunk { text, header });
            };
            let exit = loop {
                crossbeam_channel::select! {
                    recv(output_rx) -> chunk => match chunk {
                        Ok(chunk) => send(chunk),
                        Err(_) => break exit_rx.recv().ok(),
                    },
                    recv(exit_rx) -> exit => break exit.ok(),
                }
            };
            output_rx.try_iter().for_each(send);
            let _ = tx.send(PtyEvent::Exited(exit));
        });
        Ok(Some((watched, rx)))
    }

    async fn finish_on_pty(
        &self,
        pid: u32,
        handle: &SpawnedTask,
        quiet: bool,
        last: &str,
    ) -> anyhow::Result<()> {
        handle.pids.borrow_mut().remove(&pid);
        self.live_pids().lock().unwrap().remove(&pid);
        // The pty wrote to stdout itself, as `PseudoTtyProcess` tells `output`
        if !quiet && !last.is_empty() {
            let end = last.char_indices().last().map_or(0, |(i, _)| i);
            self.calls().note_external_write(&last[end..]).await?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::message_to_code;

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
