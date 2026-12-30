//! `SeriallyRunningTasks`: a run-commands task's commands one after another,
//! each a plain child as `RunningNodeProcess` runs it, or on a pty.

use std::rc::Rc;

use super::parallel_tasks::non_zero_warning;
use super::{RunningTask, Stream, TaskLauncher};
use crate::native::profiler;
use crate::native::tasks::graph::TaskIdx;
use crate::native::tasks::orchestrator::command_planning::CommandsPlan;
use crate::native::tasks::orchestrator::host::RunOutcome;
use crate::native::tasks::orchestrator::output::output_style::Prefixer;
use crate::native::tasks::orchestrator::output::paint;
use nx_child_process::plain_child;

impl TaskLauncher {
    /// `SeriallyRunningTasks`, or a lone command on a pty as
    /// `runSingleCommandWithPseudoTerminal` runs it
    pub(super) async fn run_commands(
        self: &Rc<Self>,
        task: TaskIdx,
        plan: &CommandsPlan,
        pty: bool,
        handle: &Rc<RunningTask>,
    ) -> anyhow::Result<RunOutcome> {
        let id = self.id(task);
        let lone_pty = pty && plan.commands.len() == 1;
        // As `runTask` does for a `RunningNodeProcess`
        let pane = self.config.tui.as_ref().filter(|_| !pty);
        if let Some(tui) = pane {
            tui.register_running_plain_task(id.clone());
            self.append_warnings(&id, plan);
        }
        let pane = pane.map(|_| id.as_str());
        let prefixer = plan.prefix.as_deref().map(|project| {
            Rc::new(Prefixer::for_run_commands(
                project,
                self.config.color_supported,
            ))
        });
        // `runCommands` streams nothing itself when the output is prefixed
        let quiet = if prefixer.is_some() {
            Stream::Off
        } else {
            Stream::of(plan.stream_output)
        };
        let stream = prefixer.as_ref().map_or(quiet, Stream::Prefixed);
        let mut output = String::new();
        // One terminal for all of the task's commands, so the TUI keeps them all
        let mut terminal = None;
        let mut code = 0;
        for (command, header) in plan.commands.iter().zip(&plan.headers) {
            if let Some(killed) = handle.killed_code() {
                code = killed;
                break;
            }
            // `SeriallyRunningTasks` fails at its first command. `runTask`
            // gave it a plain pane, pty or not
            if let Some(message) = &plan.env_error {
                if let Some(tui) = self.config.tui.as_ref().filter(|_| pty) {
                    tui.register_running_plain_task(id.clone());
                    self.append_warnings(&id, plan);
                }
                if let Some(tui) = &self.config.tui {
                    tui.append_plain_task_output(id.clone(), message.clone());
                }
                self.emit(message, true, stream, &mut output).await?;
                code = 1;
                break;
            }
            code = if pty {
                self.run_pty_command(
                    &id,
                    command,
                    plan,
                    prefixer.as_ref(),
                    &mut terminal,
                    handle,
                    &mut output,
                )
                .await?
            } else {
                // `RunningNodeProcess` prints it before the TUI listens
                self.emit(header, false, quiet, &mut output).await?;
                self.run_command(&id, pane, command, plan, stream, handle, &mut output)
                    .await?
            };
            if code != 0 {
                // A command Nx stopped did not fail
                if !lone_pty && handle.kill_signal().is_none() {
                    let warning = non_zero_warning(command);
                    self.emit(&warning, true, quiet, &mut output).await?;
                }
                break;
            }
        }
        Ok(RunOutcome {
            code,
            terminal_output: output,
        })
    }

    #[allow(clippy::too_many_arguments)]
    async fn run_command(
        self: &Rc<Self>,
        id: &str,
        pane: Option<&str>,
        command: &str,
        plan: &CommandsPlan,
        stream: Stream<'_>,
        handle: &Rc<RunningTask>,
        output: &mut String,
    ) -> anyhow::Result<i32> {
        let spawn_start = profiler::start();
        let stdin = plain_child::inherited_stdin();
        let spawned = plain_child::spawn(command, &plan.cwd, &plan.env, stdin);
        profiler::record("orchestrator:spawn", spawn_start);
        match spawned {
            Ok(child) => {
                let watched = self.watch_child(id, pane, child, None, stream, handle, output, None);
                Ok(watched.await?.0)
            }
            Err(e) => {
                // The 'error' event reaches no output listener to prefix it
                let stream = match stream {
                    Stream::Prefixed(_) => Stream::Off,
                    stream => stream,
                };
                let message = format!("Error: spawn {} {e}", plain_child::shell());
                self.emit(&message, true, stream, output).await?;
                Ok(1)
            }
        }
    }

    /// As `runTask` writes run-commands' warnings into the pane it registered
    pub(super) fn append_warnings(&self, id: &str, plan: &CommandsPlan) {
        let Some(tui) = &self.config.tui else {
            return;
        };
        for warning in &plan.warnings {
            let line = paint("yellow", warning, self.config.color_supported);
            tui.append_plain_task_output(id.to_string(), format!("{line}\r\n"));
        }
    }
}
