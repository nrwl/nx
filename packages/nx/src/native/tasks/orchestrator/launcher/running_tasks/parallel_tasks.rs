//! `ParallelRunningTasks`: every command of a run-commands task at once, as
//! plain children. Without `readyWhen`, the first failure stops the rest and
//! fails the task. With it, the task ends once every string is printed, and
//! the commands keep running.

use std::borrow::Cow;
use std::cell::{Cell, RefCell};
use std::rc::Rc;

use napi::Either;
use tokio::sync::mpsc;

use super::super::log_matcher::LogMatcher;
use crate::native::pseudo_terminal::process_killer::kill_process_tree_graceful;

use super::{CommandsPlan, RunningTask, Stream, TaskLauncher};
use crate::native::tasks::graph::TaskIdx;
use crate::native::tasks::orchestrator::host::RunOutcome;
use crate::native::tasks::orchestrator::output::output_style::{self, CommandStyle, Prefixer};
use nx_child_process::plain_child;

/// Each says whether a sibling had failed when it was sent, as JS reads it then
enum Event {
    /// This command's output completed `readyWhen`; its output so far
    Ready {
        index: usize,
        output: String,
        sibling_failed: bool,
    },
    /// Exited non-zero, while its output may still be unread
    FailedExit { index: usize },
    /// Exited and its output was read
    Done {
        index: usize,
        code: i32,
        output: String,
        sibling_failed: bool,
    },
}

struct Shared {
    ready_when: Vec<String>,
    /// `readyWhenStatus`: found by any command
    found: RefCell<Vec<bool>>,
    /// Each command's `exitedWithFailure`, set at its exit, before its output is read
    failed: RefCell<Vec<bool>>,
    events: mpsc::UnboundedSender<Event>,
    colors: bool,
}

/// One string of `readyWhenMatcher`: the printed text, kept across chunks,
/// matches a string holding escapes; `LogMatcher` matches text with escapes
/// inside it
struct ReadyMatcher {
    status: usize,
    matcher: LogMatcher,
    tail: String,
    matched: bool,
}

/// A command's `RunningNodeProcess` state, which `watch_child` reports to
pub(super) struct ParallelChild {
    index: usize,
    style: Option<CommandStyle>,
    shared: Rc<Shared>,
    pid: Cell<Option<u32>>,
    exited: Cell<bool>,
    /// One set per stream, so a string never spans stdout and stderr
    matchers: [RefCell<Vec<ReadyMatcher>>; 2],
}

impl ParallelChild {
    fn new(index: usize, style: Option<CommandStyle>, shared: Rc<Shared>) -> Self {
        let matchers = || {
            RefCell::new(
                shared
                    .ready_when
                    .iter()
                    .enumerate()
                    .map(|(status, pattern)| ReadyMatcher {
                        status,
                        matcher: LogMatcher::new(vec![pattern.clone()]),
                        tail: String::new(),
                        matched: false,
                    })
                    .collect(),
            )
        };
        Self {
            index,
            style,
            pid: Cell::new(None),
            exited: Cell::new(false),
            matchers: [matchers(), matchers()],
            shared,
        }
    }

    /// `addColorAndPrefix`
    pub(super) fn style<'t>(&self, text: &'t str) -> Cow<'t, str> {
        match &self.style {
            Some(style) => Cow::Owned(output_style::add_color_and_prefix(
                text,
                style,
                self.shared.colors,
            )),
            None => Cow::Borrowed(text),
        }
    }

    fn failed(&self) -> bool {
        self.shared.failed.borrow()[self.index]
    }

    fn sibling_failed(&self) -> bool {
        let failed = self.shared.failed.borrow();
        failed
            .iter()
            .enumerate()
            .any(|(i, &f)| f && i != self.index)
    }

    /// A chunk as the command printed it, after `output` took it in
    pub(super) fn chunk(&self, raw: &str, stderr: bool, output: &str) {
        if !self.shared.ready_when.is_empty() && self.completes_ready_when(raw, stderr) {
            let _ = self.shared.events.send(Event::Ready {
                index: self.index,
                output: output.to_string(),
                sibling_failed: self.sibling_failed(),
            });
        }
    }

    /// `readyWhenMatcher`: true when this chunk found a string and every
    /// string is now found. Once all are, only a failed command reports again.
    fn completes_ready_when(&self, chunk: &str, stderr: bool) -> bool {
        let all = |found: &[bool]| found.iter().all(|&f| f);
        let mut found = self.shared.found.borrow_mut();
        if all(&found) && !self.failed() {
            return false;
        }
        let mut matched_now = false;
        for entry in self.matchers[usize::from(stderr)].borrow_mut().iter_mut() {
            if entry.matched {
                continue;
            }
            let pattern = &self.shared.ready_when[entry.status];
            let printed = format!("{}{chunk}", entry.tail);
            entry.matched =
                printed.contains(pattern.as_str()) || entry.matcher.feed(chunk.to_string());
            let keep = pattern.chars().count().saturating_sub(1);
            let start = printed
                .char_indices()
                .rev()
                .take(keep)
                .last()
                .map_or(printed.len(), |(i, _)| i);
            entry.tail = printed[start..].to_string();
            if entry.matched {
                found[entry.status] = true;
                matched_now = true;
            }
        }
        matched_now && all(&found)
    }

    /// `RunningNodeProcess` at a clean exit before the `readyWhen` text
    pub(super) fn awaits_ready_when(&self) -> bool {
        !self.shared.ready_when.is_empty()
            && !self.failed()
            && !self.shared.found.borrow().iter().all(|&f| f)
    }

    pub(super) fn exited(&self, code: i32) {
        self.exited.set(true);
        self.shared.failed.borrow_mut()[self.index] = code != 0;
        if code != 0 {
            let _ = self
                .shared
                .events
                .send(Event::FailedExit { index: self.index });
        }
    }
}

/// Sends a command's `Done`, or a failure if its watcher ends without one
struct DoneReport {
    child: Rc<ParallelChild>,
    events: mpsc::UnboundedSender<Event>,
    sent: bool,
}

impl DoneReport {
    fn send(&mut self, code: i32, output: String) {
        self.sent = true;
        let _ = self.events.send(Event::Done {
            index: self.child.index,
            code,
            output,
            sibling_failed: self.child.sibling_failed(),
        });
    }
}

impl Drop for DoneReport {
    fn drop(&mut self) {
        if !self.sent {
            self.send(1, String::new());
        }
    }
}

pub(super) fn non_zero_warning(command: &str) -> String {
    format!("Warning: command \"{command}\" exited with non-zero status code")
}

/// `commandsExitedBeforeReadyWarning`
fn exited_before_ready_warning(plan: &CommandsPlan, found: &[bool]) -> String {
    let exited = match plan.commands.as_slice() {
        [command] => format!("command \"{command}\""),
        _ => "all commands".to_string(),
    };
    let missing = plan
        .ready_when
        .iter()
        .zip(found)
        .filter(|(_, found)| !**found)
        .map(|(pattern, _)| format!("\"{pattern}\""))
        .collect::<Vec<_>>()
        .join(", ");
    format!("Warning: {exited} exited before printing the readyWhen text {missing}")
}

impl TaskLauncher {
    pub(super) async fn run_parallel(
        self: &Rc<Self>,
        task: TaskIdx,
        plan: &CommandsPlan,
        handle: &Rc<RunningTask>,
    ) -> anyhow::Result<RunOutcome> {
        let id = self.id(task);
        if let Some(code) = handle.killed_code() {
            return Ok(RunOutcome {
                code,
                terminal_output: String::new(),
            });
        }
        // As `runTask` does for a `RunningNodeProcess`
        let pane = self.config.tui.as_ref().map(|tui| {
            tui.register_running_plain_task(id.clone());
            self.append_warnings(&id, plan);
        });
        let colors = self.config.color_supported;
        let prefixer = plan
            .prefix
            .as_deref()
            .map(|project| Rc::new(Prefixer::for_run_commands(project, colors)));
        // `runCommands` streams nothing itself when the output is prefixed
        let quiet = if prefixer.is_some() {
            Stream::Off
        } else {
            Stream::of(plan.stream_output)
        };
        let (events, mut rx) = mpsc::unbounded_channel();
        let shared = Rc::new(Shared {
            ready_when: plan.ready_when.clone(),
            found: RefCell::new(vec![false; plan.ready_when.len()]),
            failed: RefCell::new(vec![false; plan.commands.len()]),
            events: events.clone(),
            colors,
        });

        // Each `RunningNodeProcess` prints its header as it starts, before
        // any command's output can be read
        let mut outputs = Vec::with_capacity(plan.commands.len());
        for header in &plan.headers {
            let mut output = String::new();
            self.emit(header, false, quiet, &mut output).await?;
            outputs.push(output);
        }
        let mut children = Vec::with_capacity(plan.commands.len());
        for (index, (command, mut output)) in plan.commands.iter().zip(outputs).enumerate() {
            let child = Rc::new(ParallelChild::new(
                index,
                plan.styles.get(index).cloned(),
                Rc::clone(&shared),
            ));
            children.push(Rc::clone(&child));
            let mut report = DoneReport {
                child: Rc::clone(&child),
                events: events.clone(),
                sent: false,
            };
            let spawned = plain_child::spawn(
                command,
                &plan.cwd,
                &plan.env,
                plain_child::inherited_stdin(),
            );
            let process = match spawned {
                Ok(process) => process,
                Err(e) => {
                    // The 'error' event: the message, then an exit of 1
                    let message = child
                        .style(&format!("Error: spawn {} {e}", plain_child::shell()))
                        .into_owned();
                    self.emit(&message, true, quiet, &mut output).await?;
                    report.send(1, output);
                    continue;
                }
            };
            let pid = process.pid;
            child.pid.set(Some(pid));
            // Before its watcher runs, so a kill or a sibling's failure finds it
            handle.pids.borrow_mut().insert(pid, false);
            let (this, handle, prefixer) = (Rc::clone(self), Rc::clone(handle), prefixer.clone());
            let (id, stream_output, has_pane) = (id.clone(), plan.stream_output, pane.is_some());
            self.spawn_task(async move {
                let stream = match &prefixer {
                    Some(prefixer) => Stream::Prefixed(prefixer),
                    None => Stream::of(stream_output),
                };
                let pane = has_pane.then_some(id.as_str());
                let code = this
                    .watch_child(
                        &id,
                        pane,
                        process,
                        None,
                        stream,
                        &handle,
                        &mut output,
                        Some(&child),
                    )
                    .await
                    .map_or(1, |(code, _)| code);
                report.send(code, output);
            });
        }
        drop(events);

        if plan.ready_when.is_empty() {
            self.until_all_exit(plan, &children, &mut rx, quiet, handle)
                .await
        } else {
            self.until_ready(
                &id,
                pane.is_some(),
                plan,
                &children,
                &mut rx,
                quiet,
                prefixer.as_deref(),
                handle,
            )
            .await
        }
    }

    /// SIGTERM, not awaited, as `terminateRemainingProcesses` sends it
    fn kill_command(&self, pid: u32) {
        self.spawn_task(async move {
            kill_process_tree_graceful(pid as i32, Some(Either::A("SIGTERM".into())), None).await;
        });
    }

    /// The first failure, at its exit, stops the commands still running
    fn fail_fast(
        &self,
        children: &[Rc<ParallelChild>],
        failed: &mut Option<usize>,
        index: usize,
        handle: &RunningTask,
    ) {
        if failed.is_some() {
            return;
        }
        *failed = Some(index);
        // An exited command's pid is free for reuse
        let running = children
            .iter()
            .filter(|child| child.index != index && !child.exited.get())
            .filter_map(|child| child.pid.get());
        for pid in handle.first_signals(running) {
            self.kill_command(pid);
        }
    }

    async fn until_all_exit(
        &self,
        plan: &CommandsPlan,
        children: &[Rc<ParallelChild>],
        rx: &mut mpsc::UnboundedReceiver<Event>,
        quiet: Stream<'_>,
        handle: &RunningTask,
    ) -> anyhow::Result<RunOutcome> {
        let mut outputs = Vec::with_capacity(children.len());
        let mut failed = None;
        while outputs.len() < children.len() {
            match rx.recv().await {
                Some(Event::FailedExit { index }) => {
                    self.fail_fast(children, &mut failed, index, handle)
                }
                Some(Event::Done {
                    index,
                    code,
                    output,
                    ..
                }) => {
                    // In the order they finish
                    outputs.push(output);
                    if code != 0 {
                        self.fail_fast(children, &mut failed, index, handle);
                    }
                }
                Some(Event::Ready { .. }) => {}
                None => anyhow::bail!("a command's watcher stopped"),
            }
        }
        let mut terminal_output = outputs.join("\r\n");
        let code = match failed {
            Some(index) => {
                // A command Nx stopped did not fail
                if handle.kill_signal().is_none() {
                    let warning = non_zero_warning(&plan.commands[index]);
                    self.emit(&warning, true, quiet, &mut terminal_output)
                        .await?;
                }
                1
            }
            None => 0,
        };
        Ok(RunOutcome {
            code,
            terminal_output,
        })
    }

    /// Ends at the first command to complete `readyWhen` or to fail, or once
    /// all exit without it. The commands still running keep running.
    #[allow(clippy::too_many_arguments)]
    async fn until_ready(
        &self,
        id: &str,
        pane: bool,
        plan: &CommandsPlan,
        children: &[Rc<ParallelChild>],
        rx: &mut mpsc::UnboundedReceiver<Event>,
        quiet: Stream<'_>,
        prefixer: Option<&Prefixer>,
        handle: &RunningTask,
    ) -> anyhow::Result<RunOutcome> {
        let found = |children: &[Rc<ParallelChild>]| children[0].shared.found.borrow().clone();
        // What each command left once it exited without settling the task
        let mut closed: Vec<Option<String>> = vec![None; children.len()];
        loop {
            let settled = match rx.recv().await {
                // A failed command reports once its output is read: the text
                // a sibling prints meanwhile must not hide it
                Some(Event::Ready {
                    index,
                    output,
                    sibling_failed: false,
                }) => Some((index, 0, output)),
                Some(Event::Ready { .. } | Event::FailedExit { .. }) => None,
                Some(Event::Done {
                    index,
                    code,
                    output,
                    sibling_failed,
                }) => {
                    if code == 0 && !found(children).iter().all(|&f| f) {
                        // Kept for the warning, should all exit like this
                        closed[index] = Some(output);
                        None
                    } else if code == 0 && sibling_failed {
                        closed[index] = Some(String::new());
                        None
                    } else {
                        Some((index, code, output))
                    }
                }
                None => anyhow::bail!("a command's watcher stopped"),
            };
            if let Some((index, code, mut output)) = settled {
                if code != 0 && handle.kill_signal().is_none() {
                    let warning = non_zero_warning(&plan.commands[index]);
                    self.emit(&warning, true, quiet, &mut output).await?;
                }
                return Ok(RunOutcome {
                    code,
                    terminal_output: output,
                });
            }
            if closed.iter().all(Option::is_some) {
                let warning = exited_before_ready_warning(plan, &found(children));
                handle.tap(&warning);
                if let (true, Some(tui)) = (pane, &self.config.tui) {
                    tui.append_plain_task_output(id.to_string(), warning.clone());
                }
                match prefixer {
                    Some(prefixer) => {
                        let (lines, _) = prefixer.format(&warning, false);
                        self.calls().write_task_output(&lines, false).await?;
                    }
                    None if plan.stream_output => {
                        self.calls().write_task_output(&warning, true).await?;
                    }
                    None => {}
                }
                let mut terminal_output = closed
                    .into_iter()
                    .map(Option::unwrap_or_default)
                    .collect::<Vec<_>>()
                    .join("\r\n");
                terminal_output.push_str(&warning);
                return Ok(RunOutcome {
                    code: 1,
                    terminal_output,
                });
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ready_when_text_with_escapes_and_emoji_matches_across_chunks() {
        let pattern = "🚀\x1b[32mready";
        let (events, _rx) = mpsc::unbounded_channel();
        let shared = Rc::new(Shared {
            ready_when: vec![pattern.to_string()],
            found: RefCell::new(vec![false]),
            failed: RefCell::new(vec![false]),
            events,
            colors: false,
        });
        let child = ParallelChild::new(0, None, shared);
        assert!(!child.completes_ready_when("up 🚀\x1b[3", false));
        assert!(child.completes_ready_when("2mready", false));
    }
}
