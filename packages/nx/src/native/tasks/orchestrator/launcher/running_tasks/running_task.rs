//! `RunningTask`: what `TaskLauncher::launch` hands back, as JS's
//! `runTask` does. A kill finds the task's pids through it, its output's
//! listeners hang on it, and its outcome comes through it.

use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::rc::Rc;

use futures::future::LocalBoxFuture;
use napi::Either;
use tokio::sync::{mpsc, oneshot, watch};

use super::super::log_matcher::LogMatcher;
use super::CLOSE_AFTER_KILL;
use super::child::signal_code;
use crate::native::pseudo_terminal::process_killer::{
    kill_process_tree_graceful, normalize_signal,
};
use crate::native::tasks::orchestrator::command_planning::TaskPlan;
use crate::native::tasks::orchestrator::host::RunOutcome;

pub(in crate::native::tasks::orchestrator) struct RunningTask {
    /// The commands running now, each until it is reaped, and whether it was signaled
    pub(super) pids: RefCell<HashMap<u32, bool>>,
    /// How many commands are still read: past its exit, until its pipes close
    watched: watch::Sender<usize>,
    /// The last kill's signal, and the code a command it stops before its
    /// start reports, as `signalToCode(killSignal)`
    kill: Cell<Option<(&'static str, i32)>>,
    /// A fork's `kill` signals again on every call, as Node's does
    pub(super) resignals: Cell<bool>,
    /// Its first process started, with its TUI pane; or it ended without one
    pub(super) started: watch::Sender<bool>,
    done: watch::Sender<bool>,
    /// A server's `logMatches` check, until its output matches
    log_check: RefCell<Option<(LogMatcher, oneshot::Sender<()>)>>,
    /// The output of a task a JS handle stands for, from its start, and a
    /// receiver that settles once all reached JS
    output_watch: RefCell<Option<(OutputSender, oneshot::Receiver<()>)>>,
    /// Whether that output is sent on to JS, where a handle may read it
    pub(in crate::native::tasks::orchestrator) output_wanted: Cell<bool>,
    /// Its run, until `results` starts it
    run: RefCell<Option<Run>>,
    printed_by_host: bool,
    writes_own_output: bool,
}

type Run = Box<dyn FnOnce(Rc<RunningTask>) -> LocalBoxFuture<'static, anyhow::Result<RunOutcome>>>;

type OutputSender = mpsc::UnboundedSender<Forwarded>;
type OutputChunks = mpsc::UnboundedReceiver<Forwarded>;

pub(in crate::native::tasks::orchestrator) enum Forwarded {
    /// A chunk, and whether it is a command header
    Chunk(String, bool),
    /// Settles once the chunks before it reached JS
    Flush(oneshot::Sender<()>),
}

/// A command being read. Dropped however its watcher returns, so no later
/// kill finds its pid.
pub(super) struct Watched<'a> {
    handle: &'a RunningTask,
    pub(super) pid: u32,
}

impl Drop for Watched<'_> {
    fn drop(&mut self) {
        self.handle.pids.borrow_mut().remove(&self.pid);
        self.handle.watched.send_modify(|watched| *watched -= 1);
    }
}

/// Wakes a task's waiters however its run ends, a panic included
pub(super) struct Ended<'a>(pub(super) &'a RunningTask);

impl Drop for Ended<'_> {
    fn drop(&mut self) {
        self.0.started.send_replace(true);
        self.0.done.send_replace(true);
    }
}

impl RunningTask {
    pub(super) fn new(
        plan: TaskPlan,
        run: impl FnOnce(
            TaskPlan,
            Rc<RunningTask>,
        ) -> LocalBoxFuture<'static, anyhow::Result<RunOutcome>>
        + 'static,
    ) -> Self {
        Self {
            pids: RefCell::default(),
            watched: watch::Sender::new(0),
            kill: Cell::new(None),
            resignals: Cell::new(false),
            started: watch::Sender::new(false),
            done: watch::Sender::new(false),
            log_check: RefCell::default(),
            output_watch: RefCell::default(),
            output_wanted: Cell::new(true),
            printed_by_host: plan.printed_by_host(),
            writes_own_output: matches!(&plan, TaskPlan::Fork(fork) if fork.output_path.is_some()),
            run: RefCell::new(Some(Box::new(move |running| run(plan, running)))),
        }
    }

    /// `getResults`, which its one caller awaits. The run starts at the first poll.
    pub(in crate::native::tasks::orchestrator) async fn results(
        self: &Rc<Self>,
    ) -> anyhow::Result<RunOutcome> {
        let run = self.run.borrow_mut().take();
        let run = run.expect("a running task's results are awaited once");
        run(Rc::clone(self)).await
    }

    /// See `TaskPlan::printed_by_host`
    pub(in crate::native::tasks::orchestrator) fn printed_by_host(&self) -> bool {
        self.printed_by_host
    }

    /// Whether it is a fork that writes its own output file
    pub(in crate::native::tasks::orchestrator) fn writes_own_output(&self) -> bool {
        self.writes_own_output
    }

    /// Settles once the output tapped here shows every pattern
    pub(in crate::native::tasks::orchestrator) fn watch_log(
        &self,
        patterns: Vec<String>,
    ) -> oneshot::Receiver<()> {
        let (matched, receiver) = oneshot::channel();
        *self.log_check.borrow_mut() = Some((LogMatcher::new(patterns), matched));
        receiver
    }

    /// A process's output as shown, never a command header, as `onOutput`
    /// hands it on: to `waitForLogMatch`, and to a JS handle
    pub(super) fn tap(&self, text: &str) {
        // Node emits no empty 'data' event
        if text.is_empty() {
            return;
        }
        self.forward(text, false);
        let mut check = self.log_check.borrow_mut();
        // As `waitForLogMatch` stops reading once its check settles
        if check
            .as_ref()
            .is_some_and(|(_, matched)| matched.is_closed())
        {
            *check = None;
        }
        if check
            .as_mut()
            .is_some_and(|(matcher, _)| matcher.feed(text.to_string()))
            && let Some((_, matched)) = check.take()
        {
            let _ = matched.send(());
        }
    }

    /// A pty's chunk: a command header goes only to a JS handle
    pub(super) fn pty_chunk(&self, text: &str, header: bool) {
        if header {
            self.forward(text, true);
        } else {
            self.tap(text);
        }
    }

    pub(in crate::native::tasks::orchestrator) fn has_js_handle(&self) -> bool {
        self.output_watch.borrow().is_some()
    }

    /// The chunks for a JS handle, and a sender to settle once all reached
    /// JS; `None` if it is already watched
    pub(in crate::native::tasks::orchestrator) fn watch_output(
        &self,
    ) -> Option<(OutputChunks, oneshot::Sender<()>)> {
        let mut watch = self.output_watch.borrow_mut();
        if watch.is_some() {
            return None;
        }
        let (sender, chunks) = mpsc::unbounded_channel();
        let (drained_tx, drained) = oneshot::channel();
        *watch = Some((sender, drained));
        Some((chunks, drained_tx))
    }

    pub(super) fn forward(&self, text: &str, header: bool) {
        if !self.output_wanted.get() {
            return;
        }
        if let Some((sender, _)) = &*self.output_watch.borrow() {
            let _ = sender.send(Forwarded::Chunk(text.to_string(), header));
        }
    }

    /// Once the output a JS handle reads so far has reached it
    pub(in crate::native::tasks::orchestrator) async fn output_flushed(&self) {
        let (flushed_tx, flushed) = oneshot::channel();
        let sent = match &*self.output_watch.borrow() {
            Some((sender, _)) => sender.send(Forwarded::Flush(flushed_tx)).is_ok(),
            None => false,
        };
        if sent {
            let _ = flushed.await;
        }
    }

    /// Once the output a JS handle reads has reached it, and no more goes on
    pub(in crate::native::tasks::orchestrator) async fn output_drained(&self) {
        let watch = self.output_watch.borrow_mut().take();
        if let Some((sender, drained)) = watch {
            drop(sender);
            let _ = drained.await;
        }
    }

    /// Records a kill, `signal ?? 'SIGTERM'` as JS keeps it; the signal to send
    pub(in crate::native::tasks::orchestrator) fn mark_killed(
        &self,
        signal: Option<&Either<String, i32>>,
    ) -> &'static str {
        let sent = normalize_signal(signal).unwrap_or("SIGTERM");
        let code = match signal {
            None => signal_code("SIGTERM"),
            Some(Either::A(name)) => signal_code(name),
            Some(Either::B(_)) => 128,
        };
        self.kill.set(Some((sent, code)));
        sent
    }

    /// The code a command a kill stops before its start reports
    pub(super) fn killed_code(&self) -> Option<i32> {
        self.kill.get().map(|(_, code)| code)
    }

    pub(super) fn kill_signal(&self) -> Option<&'static str> {
        self.kill.get().map(|(signal, _)| signal)
    }

    pub(in crate::native::tasks::orchestrator) async fn wait_started(&self) {
        let _ = self.started.subscribe().wait_for(|started| *started).await;
    }

    pub(super) fn watch_pid(&self, pid: u32) -> Watched<'_> {
        self.pids.borrow_mut().entry(pid).or_insert(false);
        self.watched.send_modify(|watched| *watched += 1);
        Watched { handle: self, pid }
    }

    /// Whether a command is still running or read, as after a `readyWhen` match
    pub(in crate::native::tasks::orchestrator) fn commands_left(&self) -> bool {
        *self.watched.borrow() > 0 || !self.pids.borrow().is_empty()
    }

    /// Once no command is left
    pub(in crate::native::tasks::orchestrator) async fn commands_gone(&self) {
        let mut watched = self.watched.subscribe();
        let _ = watched.wait_for(|_| !self.commands_left()).await;
    }

    /// Those of `pids` not signaled yet, now marked signaled: as
    /// `RunningNodeProcess.kill`, each process gets one signal
    pub(super) fn first_signals(&self, pids: impl IntoIterator<Item = u32>) -> Vec<u32> {
        let mut running = self.pids.borrow_mut();
        pids.into_iter()
            .filter(|pid| {
                running
                    .get_mut(pid)
                    .is_some_and(|signaled| !std::mem::replace(signaled, true))
            })
            .collect()
    }

    /// `RunningNodeProcess.kill`: `signal` to the tree, then wait briefly for the end
    pub(in crate::native::tasks::orchestrator) async fn kill(
        &self,
        signal: Option<&Either<String, i32>>,
    ) {
        let signal = self.mark_killed(signal);
        let running: Vec<u32> = self.pids.borrow().keys().copied().collect();
        let pids = match self.resignals.get() {
            true => running,
            false => self.first_signals(running),
        };
        futures::future::join_all(pids.into_iter().map(|pid| {
            kill_process_tree_graceful(pid as i32, Some(Either::A(signal.into())), None)
        }))
        .await;
        let mut done = self.done.subscribe();
        let closed = async {
            let _ = done.wait_for(|done| *done).await;
            self.commands_gone().await;
        };
        let _ = tokio::time::timeout(CLOSE_AFTER_KILL, closed).await;
    }
}

#[cfg(test)]
mod tests {
    use super::RunningTask;
    use crate::native::tasks::orchestrator::command_planning::TaskPlan;
    use napi::Either;

    fn handle() -> RunningTask {
        RunningTask::new(TaskPlan::Noop, |_, _| unreachable!())
    }

    #[test]
    fn a_kill_keeps_the_code_js_gives_its_signal() {
        let handle = handle();
        let name = |s: &str| Some(Either::A(s.to_string()));
        for (signal, sent, code) in [
            (None, "SIGTERM", 143),
            (name("SIGHUP"), "SIGHUP", 129),
            (name("SIGINT"), "SIGINT", 130),
            (name("SIGQUIT"), "SIGQUIT", 131),
            (name("SIGTERM"), "SIGTERM", 143),
            (name("SIGKILL"), "SIGKILL", 128),
            (Some(Either::B(2)), "SIGINT", 128),
        ] {
            assert_eq!(handle.mark_killed(signal.as_ref()), sent);
            assert_eq!(handle.killed_code(), Some(code), "{signal:?}");
        }
    }

    #[test]
    fn a_settled_log_check_reads_no_more_output() {
        let handle = handle();
        drop(handle.watch_log(vec!["ready".into()]));
        handle.tap("still starting");
        assert!(handle.log_check.borrow().is_none());
    }
}
