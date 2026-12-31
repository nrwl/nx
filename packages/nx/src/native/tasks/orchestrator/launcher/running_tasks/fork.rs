//! A JS executor forked in its own Node, as `NodeChildProcessWithNonDirectOutput`
//! reads it, or `NodeChildProcessWithDirectOutput` when it writes its own
//! output. On a pty, `pty.rs` runs it.

use std::rc::Rc;

use super::child::{Ipc, signal_name};
use super::{RunningTask, Stream, TaskLauncher};
use crate::native::profiler;
use crate::native::tasks::graph::TaskIdx;
use crate::native::tasks::orchestrator::command_planning::ForkPlan;
use crate::native::tasks::orchestrator::host::{RunOutcome, TaskStatus};
use crate::native::tasks::orchestrator::output::output_style::Prefixer;
use crate::native::terminal;
use nx_child_process::node_fork;

impl TaskLauncher {
    /// `forkProcessWithPrefixAndNotTTY`, `forkProcessWithPseudoTerminal` for a
    /// plan on a pty, or `forkProcessDirectOutputCapture` for one with an
    /// output path: the executor in its own Node, told what to run over IPC
    pub(super) async fn run_fork(
        self: &Rc<Self>,
        task: TaskIdx,
        plan: &ForkPlan,
        handle: &Rc<RunningTask>,
    ) -> anyhow::Result<RunOutcome> {
        let id = self.id(task);
        if plan.pty {
            let mut output = String::new();
            let code = match handle.killed_code() {
                Some(code) => code,
                None => self.run_pty_fork(&id, plan, handle, &mut output).await?,
            };
            return Ok(RunOutcome {
                code,
                terminal_output: output,
            });
        }
        // As `runTask` does for a forked task without a pty
        let pane = self.config.tui.as_ref().map(|tui| {
            tui.register_running_plain_task(id.clone());
            id.as_str()
        });
        let prefixer = plan
            .prefix
            .as_deref()
            .map(|project| Rc::new(Prefixer::for_fork(project, self.config.color_supported)));
        let stream = match &prefixer {
            _ if !plan.stream_output => Stream::Off,
            Some(prefixer) => Stream::Prefixed(prefixer),
            None => Stream::Lines,
        };
        let mut output = String::new();
        if let Some(code) = handle.killed_code() {
            return Ok(RunOutcome {
                code,
                terminal_output: output,
            });
        }
        handle.resignals.set(true);
        let direct = plan.output_path.is_some();
        // The child writes fd 1 and 2 itself, after what Rust has queued
        if direct {
            let _ = tokio::task::spawn_blocking(terminal::flush).await;
        }
        let spawn_start = profiler::start();
        let forked = node_fork::fork(&plan.argv, &plan.cwd, &plan.env, direct);
        profiler::record("orchestrator:spawn", spawn_start);
        let code = match forked {
            Ok(node) => {
                let ipc = Ipc {
                    messages: node.messages,
                    sender: node.sender,
                    message: &plan.message,
                };
                let (code, signal) = self
                    .watch_child(
                        &id,
                        pane,
                        node.child,
                        Some(ipc),
                        stream,
                        handle,
                        &mut output,
                        None,
                    )
                    .await?;
                if let Some(path) = &plan.output_path {
                    return self
                        .direct_output(task, path, plan.stream_output, code, signal)
                        .await;
                }
                code
            }
            Err(e) => {
                let program = plan.argv.first().map_or("", String::as_str);
                self.emit(
                    &format!("Error: spawn {program} {e}"),
                    true,
                    stream,
                    &mut output,
                )
                .await?;
                // Printed here, as the host prints no direct fork's output
                if direct && !plan.stream_output {
                    let failure = TaskStatus::Failure;
                    self.life_cycles.print_output(&id, failure, &output).await?;
                }
                1
            }
        };
        Ok(RunOutcome {
            code,
            terminal_output: output,
        })
    }

    /// `forkProcessDirectOutputCapture`'s exit: what the child wrote, printed
    /// unless it streamed. A file it cannot read fails a discrete task, as its
    /// `getResults` rejects.
    async fn direct_output(
        &self,
        task: TaskIdx,
        path: &str,
        stream_output: bool,
        code: i32,
        signal: Option<i32>,
    ) -> anyhow::Result<RunOutcome> {
        let id = self.id(task);
        let read = {
            let path = path.to_string();
            tokio::task::spawn_blocking(move || std::fs::read(path)).await?
        };
        match read {
            Ok(bytes) => {
                let terminal_output = String::from_utf8_lossy(&bytes).into_owned();
                if !stream_output {
                    let status = match code {
                        0 => TaskStatus::Success,
                        _ => TaskStatus::Failure,
                    };
                    self.life_cycles
                        .print_output(&id, status, &terminal_output)
                        .await?;
                }
                Ok(RunOutcome {
                    code,
                    terminal_output,
                })
            }
            Err(e) => {
                let error = format!("Cannot open {path}: {e}");
                let signal = signal.map_or("null", signal_name);
                let unable = format!(
                    "Unable to print terminal output for Task \"{id}\".\nTask failed with Exit Code {code} and Signal \"{signal}\".\n\nReceived error message:\n{error}"
                );
                tracing::info!("{unable}");
                // A continuous task's exit handler reads no output
                Ok(match self.graph[task].is_continuous() {
                    true => RunOutcome {
                        code,
                        terminal_output: String::new(),
                    },
                    false => RunOutcome {
                        code: 1,
                        terminal_output: error,
                    },
                })
            }
        }
    }
}
