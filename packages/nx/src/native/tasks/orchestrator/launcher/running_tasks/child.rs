//! A spawned child, read until it exits and its pipes close, with its
//! output shown as it comes.

#[cfg(unix)]
use std::os::unix::process::ExitStatusExt;
use std::process::ExitStatus;
use std::rc::Rc;
use std::sync::Arc;
use std::time::Duration;

use futures::FutureExt;
use napi::Either;
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::sync::oneshot;

use super::parallel_tasks::ParallelChild;
use super::{DRAIN_AFTER_EXIT, RunningTask, Stream, TaskLauncher};
use crate::native::pseudo_terminal::process_killer::kill_process_tree_graceful;
use crate::native::pseudo_terminal::utf8_carry::Utf8Carry;
use crate::native::tasks::orchestrator::output::output_style;
use nx_child_process::{node_fork, plain_child};

/// A forked child's channel and the message that starts it
pub(super) struct Ipc<'a> {
    pub(super) messages: node_fork::IpcReceiver,
    pub(super) sender: node_fork::IpcSender,
    pub(super) message: &'a str,
}

/// The signal that ended a child
#[cfg(unix)]
fn exit_signal(status: &ExitStatus) -> Option<i32> {
    status.signal()
}

#[cfg(windows)]
fn exit_signal(_: &ExitStatus) -> Option<i32> {
    None
}

/// A signal's name, as Node gives it
#[cfg(unix)]
pub(super) fn signal_name(signal: i32) -> &'static str {
    nix::sys::signal::Signal::try_from(signal).map_or("null", |s| s.as_str())
}

#[cfg(windows)]
pub(super) fn signal_name(_: i32) -> &'static str {
    "null"
}

/// What JS reads as a child's code. Windows has no signals, and a code Node
/// reads as unsigned stays signed here.
#[cfg(windows)]
pub(in crate::native::tasks::orchestrator) fn signal_to_code(status: &ExitStatus) -> i32 {
    status.code().unwrap_or(1)
}

#[cfg(unix)]
pub(in crate::native::tasks::orchestrator) fn signal_to_code(status: &ExitStatus) -> i32 {
    status
        .code()
        .unwrap_or_else(|| signal_code(status.signal().map_or("null", signal_name)))
}

/// `signalToCode`
pub(super) fn signal_code(signal: &str) -> i32 {
    match signal {
        "SIGHUP" => 129,
        "SIGINT" => 130,
        "SIGQUIT" => 131,
        "SIGTERM" => 143,
        _ => 128,
    }
}

/// One of a child's output pipes, until it closes
pub(in crate::native::tasks::orchestrator) struct Pipe<R> {
    reader: Option<R>,
    pub carry: Utf8Carry,
    buf: Vec<u8>,
}

impl<R: AsyncRead + Unpin> Pipe<R> {
    pub fn new(reader: Option<R>) -> Self {
        Self {
            reader,
            carry: Utf8Carry::default(),
            buf: vec![0u8; 64 * 1024],
        }
    }

    pub fn open(&self) -> bool {
        self.reader.is_some()
    }

    /// The next decoded text; closes the pipe at its end
    pub async fn read(&mut self) -> String {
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

impl TaskLauncher {
    /// Reads a spawned child until it exits and its pipes and IPC channel
    /// close, or a descendant holds them past the drain. Returns its exit code,
    /// and the signal that ended it.
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn watch_child(
        self: &Rc<Self>,
        id: &str,
        pane: Option<&str>,
        child: plain_child::PlainChild,
        ipc: Option<Ipc<'_>>,
        stream: Stream<'_>,
        handle: &Rc<RunningTask>,
        output: &mut String,
        command: Option<&Rc<ParallelChild>>,
    ) -> anyhow::Result<(i32, Option<i32>)> {
        let pid = child.pid;
        let reading = self.reading();
        let _watched = handle.watch_pid(pid);
        self.live_pids().lock().unwrap().insert(pid, ipc.is_some());
        if let Some(task_processes) = &self.config.task_processes {
            task_processes.register_task_process(id.to_string(), pid as i32);
        }
        handle.started.send_replace(true);
        let live_pids = Arc::clone(self.live_pids());
        let (stdout, stderr, mut exit) = child.watch(move || {
            live_pids.lock().unwrap().remove(&pid);
        });
        // A kill during an await before the spawn found no pid to signal. Not
        // awaited: until the loop below reaps it, a zombie looks alive.
        if let Some(signal) = handle.kill_signal()
            && !handle.first_signals([pid]).is_empty()
        {
            tokio::task::spawn_local(kill_process_tree_graceful(
                pid as i32,
                Some(Either::A(signal.into())),
                None,
            ));
        }
        self.task_process_started(id, pid).await?;

        // A fork's result waits on its 'close' with no limit
        let drains = ipc.is_none();
        let (mut messages, mut sending) = match ipc {
            Some(Ipc {
                messages,
                mut sender,
                message,
            }) => {
                // Sent while the output is read: a child blocked writing a
                // full pipe reads no messages. The sender is kept, as closing
                // the channel would fail the child's `process.send`.
                let sending = async move {
                    let _ = sender.send(message).await;
                    sender
                }
                .boxed_local();
                (Some(messages), Some(sending))
            }
            None => (None, None),
        };
        let mut _sender = None;
        let mut stdout = Pipe::new(stdout);
        let mut stderr = Pipe::new(stderr);
        let messages_open =
            |m: &Option<node_fork::IpcReceiver>| m.as_ref().is_some_and(|m| m.open());
        let mut code = None;
        let mut signal = None;
        let drain = tokio::time::sleep(Duration::MAX);
        tokio::pin!(drain);
        let mut draining = false;
        let parallel = command.map(|c| &**c);
        while code.is_none() || stdout.open() || stderr.open() || messages_open(&messages) {
            tokio::select! {
                biased;
                text = stdout.read(), if stdout.open() => self.emit_child_output(pane, &text, false, stream, output, parallel, handle).await?,
                text = stderr.read(), if stderr.open() => self.emit_child_output(pane, &text, true, stream, output, parallel, handle).await?,
                message = async { messages.as_mut().unwrap().recv().await }, if messages_open(&messages) => {
                    // Re-emitted, as `NodeChildProcessWithNonDirectOutput` does
                    match message {
                        Some(Ok(message)) => self.calls().send_to_parent(&message.json).await?,
                        // Node would throw
                        Some(Err(e)) => {
                            let error = format!("Error: the executor sent a message that is not JSON: {e}\n");
                            self.emit(&error, true, stream, output).await?;
                        }
                        None => {}
                    }
                }
                sender = async { sending.as_mut().unwrap().await }, if sending.is_some() => {
                    sending = None;
                    _sender = Some(sender);
                }
                _ = exit.exited(), if code.is_none() => {
                    // Before the reap frees the pid for reuse
                    handle.pids.borrow_mut().remove(&pid);
                    self.live_pids().lock().unwrap().remove(&pid);
                    let status = exit.reap();
                    signal = status.as_ref().ok().and_then(exit_signal);
                    let exited = status.map_or(1, |status| signal_to_code(&status));
                    if let Some(command) = command {
                        command.exited(exited);
                    }
                    code = Some(exited);
                    if drains {
                        drain.as_mut().reset(tokio::time::Instant::now() + DRAIN_AFTER_EXIT);
                        draining = true;
                    }
                }
                _ = &mut drain, if draining => {
                    // A clean exit before the `readyWhen` text waits on 'close'
                    if parallel.is_some_and(ParallelChild::awaits_ready_when) {
                        draining = false;
                    } else {
                        break;
                    }
                }
            }
        }
        if stdout.open() || stderr.open() {
            self.read_on(pane, [stdout, stderr], stream, command, handle, reading);
        }
        Ok((code.unwrap_or(1), signal))
    }

    /// `RunningNodeProcess` keeps its listeners once its result settles: a
    /// descendant still writing sees its output shown, not a closed pipe
    fn read_on<R: AsyncRead + Unpin + 'static>(
        self: &Rc<Self>,
        pane: Option<&str>,
        pipes: [Pipe<R>; 2],
        stream: Stream<'_>,
        command: Option<&Rc<ParallelChild>>,
        handle: &Rc<RunningTask>,
        reading: oneshot::Sender<()>,
    ) {
        let this = Rc::clone(self);
        let pane = pane.map(str::to_string);
        let (prefixer, stream) = stream.detach();
        let command = command.cloned();
        let handle = Rc::clone(handle);
        self.spawn_task(async move {
            let _reading = reading;
            let stream = prefixer.as_ref().map_or(stream, Stream::Prefixed);
            let [mut stdout, mut stderr] = pipes;
            let mut shown = String::new();
            while stdout.open() || stderr.open() {
                let (text, is_stderr) = tokio::select! {
                    text = stdout.read(), if stdout.open() => (text, false),
                    text = stderr.read(), if stderr.open() => (text, true),
                };
                shown.clear();
                // Read on even so: a closed pipe would end the descendant
                let _ = this
                    .emit_child_output(
                        pane.as_deref(),
                        &text,
                        is_stderr,
                        stream,
                        &mut shown,
                        command.as_deref(),
                        &handle,
                    )
                    .await;
            }
        });
    }

    /// Held while a child's output is read or its pid is in `live_pids`,
    /// either of which can outlast its task
    pub(super) fn reading(&self) -> oneshot::Sender<()> {
        let (reading, read) = oneshot::channel();
        let mut readers = self.readers.borrow_mut();
        readers.retain_mut(|r| r.try_recv() == Err(oneshot::error::TryRecvError::Empty));
        readers.push(read);
        reading
    }

    /// Resolves once every output reader has ended
    pub(in crate::native::tasks::orchestrator) async fn readers_ended(&self) {
        loop {
            let readers = std::mem::take(&mut *self.readers.borrow_mut());
            if readers.is_empty() {
                return;
            }
            for reader in readers {
                let _ = reader.await;
            }
        }
    }

    /// A parallel command's output takes its style, then counts toward
    /// `readyWhen`
    #[allow(clippy::too_many_arguments)]
    async fn emit_child_output(
        &self,
        pane: Option<&str>,
        text: &str,
        stderr: bool,
        stream: Stream<'_>,
        output: &mut String,
        command: Option<&ParallelChild>,
        handle: &RunningTask,
    ) -> anyhow::Result<()> {
        let Some(command) = command else {
            handle.tap(text);
            return self.emit_output(pane, text, stderr, stream, output).await;
        };
        // Node has no empty 'data' event, and picocolors would color nothing
        if text.is_empty() {
            return Ok(());
        }
        let styled = command.style(text);
        handle.tap(&styled);
        self.emit_output(pane, &styled, stderr, stream, output)
            .await?;
        command.chunk(text, stderr, output);
        Ok(())
    }

    /// A child's output, which the TUI shows in the task's pane as it comes
    async fn emit_output(
        &self,
        pane: Option<&str>,
        text: &str,
        stderr: bool,
        stream: Stream<'_>,
        output: &mut String,
    ) -> anyhow::Result<()> {
        if let (Some(id), Some(tui)) = (pane, &self.config.tui)
            && !text.is_empty()
        {
            tui.append_plain_task_output(id.to_string(), text.to_string());
        }
        self.emit(text, stderr, stream, output).await
    }

    pub(super) async fn emit(
        &self,
        text: &str,
        stderr: bool,
        stream: Stream<'_>,
        output: &mut String,
    ) -> anyhow::Result<()> {
        if text.is_empty() {
            return Ok(());
        }
        match stream {
            Stream::Off => {}
            Stream::Raw => self.calls().write_task_output(text, stderr).await?,
            Stream::Lines => {
                let lines = output_style::format_lines(text, None);
                if !lines.is_empty() {
                    self.calls().write_task_output(&lines, stderr).await?;
                }
            }
            Stream::Prefixed(prefixer) => {
                let (lines, stderr) = prefixer.format(text, stderr);
                if !lines.is_empty() {
                    self.calls().write_task_output(&lines, stderr).await?;
                }
            }
        }
        output.push_str(text);
        Ok(())
    }
}

#[cfg(all(test, unix))]
mod tests {
    use std::os::unix::process::ExitStatusExt;
    use std::process::ExitStatus;

    use super::signal_to_code;

    #[test]
    fn a_child_ended_by_a_signal_gets_the_code_js_gives_it() {
        for (wait_status, code) in [
            (3 << 8, 3),
            (1, 129),
            (2, 130),
            (3, 131),
            (15, 143),
            (9, 128),
        ] {
            assert_eq!(
                signal_to_code(&ExitStatus::from_raw(wait_status)),
                code,
                "{wait_status}"
            );
        }
    }
}
