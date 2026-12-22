//! Where each task is in its run, one record per task

use super::*;
use launcher::{JsHandle, RunningTask};
use tokio::sync::watch;
use tokio_util::sync::CancellationToken;

/// Why a readiness wait ended without the producer being ready
#[derive(Debug, Clone)]
pub enum ReadinessError {
    /// `ProducerFailedError`: the row says it failed
    ProducerFailed(String),
    /// `NotReadyError`: it exited or was stopped first
    NotReady(String),
    Other(String),
}

impl ReadinessError {
    pub fn message(&self) -> &str {
        match self {
            Self::ProducerFailed(m) | Self::NotReady(m) | Self::Other(m) => m,
        }
    }

    pub(super) fn not_ready(task_id: &str, reason: &str) -> Self {
        Self::NotReady(format!(
            "Task \"{task_id}\" {reason} before it became ready."
        ))
    }
}

type Verdict = Option<Result<(), ReadinessError>>;

/// `ReadinessState`: settles once, then a restart arms a new one
pub(super) struct Readiness {
    pub(super) settled: bool,
    pub(super) verdict: watch::Sender<Verdict>,
    /// Aborts this process's row polls; JS aborts its own probe
    pub(super) aborted: Rc<Cell<bool>>,
    /// Cancels the probe this thread runs
    pub(super) probe: Option<CancellationToken>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum StopReason {
    Fulfilled,
    Interrupted,
    Crashed,
}

#[derive(Debug, Clone)]
pub(super) struct ContinuousEntry {
    /// Start order: JS walks these in insertion order
    pub seq: usize,
    pub group_id: usize,
    pub owns_running_tasks_service: bool,
    pub stopping_reason: Option<StopReason>,
}

/// The exit of a continuous task's latest start
#[derive(Clone, Copy, Default)]
pub(super) struct ExitState {
    /// How many times it started; 0 if never
    pub(super) started: u64,
    pub(super) handled: bool,
}

/// One task's run. Its facts overlap: a task skipped while its process is
/// planned is both running and done
#[derive(Default)]
pub(super) struct TaskRun {
    /// Its process runs on a worker here; whether a stop asked it to end
    pub(super) running: Option<bool>,
    /// Discrete runs, through `endTasks`, not yet returned
    pub(super) in_run: u32,
    /// Finished; its `endTasks` is in flight with `postRunSteps`
    pub(super) ending: bool,
    pub(super) status: Option<TaskStatus>,
    /// Its start and end, as its JS `Task` carries them
    pub(super) times: (Option<f64>, Option<f64>),
    /// A batch worker reported its times, until `endTasks` hands JS `times`
    pub(super) reported_times: bool,
    /// Rust stopped it, until `endTasks` hands JS its `times`' end
    pub(super) stopped_at: bool,
    /// A continuous task's entry while it runs
    pub(super) continuous: Option<ContinuousEntry>,
    /// A continuous task's group and claim, kept past its entry
    pub(super) continuous_group: Option<(usize, bool)>,
    pub(super) exit: ExitState,
    /// Starts of a continuous task whose entry does not exist yet
    pub(super) starting: u32,
    /// Exits of a continuous task whose left commands still run
    pub(super) commands_left: u32,
    /// A continuous task's run here, until its exit is handled
    pub(super) run: Option<SharedUnit>,
    /// The JS handle to a continuous task this thread runs, until it exits
    pub(super) js_handle: Option<Rc<dyn JsHandle>>,
    /// Its processes, from their launch until they end, for a kill to find
    pub(super) running_task: Option<Rc<RunningTask>>,
    /// A server another process runs that this thread watches; setting the
    /// flag stops the watch
    pub(super) shared: Option<Rc<Cell<bool>>>,
    /// Its readiness check this start; a restart arms a new one
    pub(super) readiness: Option<Readiness>,
    /// Readiness failures whose completion is in flight; its exit waits for them
    pub(super) readiness_failing: u32,
    /// Why it failed its check, appended to its kept output
    pub(super) readiness_failure: Option<String>,
}

/// Counts on a task's run until dropped
pub(super) struct Flag {
    runs: Rc<TaskRuns>,
    task: TaskIdx,
    field: fn(&mut TaskRun) -> &mut u32,
}

impl Drop for Flag {
    fn drop(&mut self) {
        let field = self.field;
        self.runs.write(self.task, |r| *field(r) -= 1);
    }
}

pub(super) struct TaskRuns {
    runs: RefCell<PerTask<TaskRun>>,
    completed_order: RefCell<Vec<TaskIdx>>,
    /// Wakes `wait_until` after a `write`
    changed: Notify,
}

impl TaskRuns {
    pub(super) fn new(tasks: usize) -> Self {
        Self {
            runs: RefCell::new((0..tasks).map(|_| TaskRun::default()).collect()),
            completed_order: RefCell::default(),
            changed: Notify::new(),
        }
    }

    pub(super) fn read<R>(&self, task: TaskIdx, read: impl FnOnce(&TaskRun) -> R) -> R {
        read(&self.runs.borrow()[task])
    }

    /// Changes a task's run and wakes whatever waits on it
    pub(super) fn write<R>(&self, task: TaskIdx, write: impl FnOnce(&mut TaskRun) -> R) -> R {
        let written = write(&mut self.runs.borrow_mut()[task]);
        self.changed.notify_waiters();
        written
    }

    pub(super) fn running_task(&self, task: TaskIdx) -> Option<Rc<RunningTask>> {
        self.runs.borrow()[task].running_task.clone()
    }

    pub(super) fn keep_running_task(&self, task: TaskIdx, running: &Rc<RunningTask>) {
        self.runs.borrow_mut()[task].running_task = Some(Rc::clone(running));
    }

    /// Drops `running`, unless a restart replaced it
    pub(super) fn forget_running_task(&self, task: TaskIdx, running: &Rc<RunningTask>) {
        let kept = &mut self.runs.borrow_mut()[task].running_task;
        if kept.as_ref().is_some_and(|kept| Rc::ptr_eq(kept, running)) {
            *kept = None;
        }
    }

    pub(super) fn any(&self, test: impl Fn(&TaskRun) -> bool) -> bool {
        self.runs.borrow().iter().any(test)
    }

    /// What `visit` returns for each task, in task order
    pub(super) fn each<R>(
        &self,
        mut visit: impl FnMut(TaskIdx, &mut TaskRun) -> Option<R>,
    ) -> Vec<(TaskIdx, R)> {
        let mut runs = self.runs.borrow_mut();
        let found = runs
            .0
            .iter_mut()
            .enumerate()
            .filter_map(|(i, r)| {
                let t = TaskIdx::new(i);
                visit(t, r).map(|found| (t, found))
            })
            .collect();
        drop(runs);
        self.changed.notify_waiters();
        found
    }

    /// Counts one on `task`'s run until the returned guard drops
    pub(super) fn raise(
        self: &Rc<Self>,
        task: TaskIdx,
        field: fn(&mut TaskRun) -> &mut u32,
    ) -> Flag {
        self.write(task, |r| *field(r) += 1);
        Flag {
            runs: Rc::clone(self),
            task,
            field,
        }
    }

    pub(super) async fn wait_until_none(&self, busy: impl Fn(&TaskRun) -> bool) {
        loop {
            let changed = self.changed.notified();
            tokio::pin!(changed);
            changed.as_mut().enable();
            if !self.any(&busy) {
                return;
            }
            changed.await;
        }
    }

    pub(super) async fn wait_until(&self, task: TaskIdx, done: impl Fn(&TaskRun) -> bool) {
        loop {
            let changed = self.changed.notified();
            tokio::pin!(changed);
            changed.as_mut().enable();
            if self.read(task, &done) {
                return;
            }
            changed.await;
        }
    }

    pub(super) fn status(&self, task: TaskIdx) -> Option<TaskStatus> {
        self.runs.borrow()[task].status
    }

    pub(super) fn is_completed(&self, task: TaskIdx) -> bool {
        self.status(task).is_some()
    }

    pub(super) fn record(&self, task: TaskIdx, status: TaskStatus) {
        let first = self.runs.borrow_mut()[task]
            .status
            .replace(status)
            .is_none();
        if first {
            self.completed_order.borrow_mut().push(task);
        }
    }

    /// Each completed task's status, in completion order
    pub(super) fn in_order(&self) -> Vec<(TaskIdx, TaskStatus)> {
        let runs = self.runs.borrow();
        self.completed_order
            .borrow()
            .iter()
            .map(|&t| (t, runs[t].status.expect("a completed task has a status")))
            .collect()
    }

    pub(super) fn start_running(&self, task: TaskIdx) {
        self.runs.borrow_mut()[task].running = Some(false);
    }

    /// Whether it was being stopped
    pub(super) fn stop_running(&self, task: TaskIdx) -> bool {
        self.runs.borrow_mut()[task].running.take().unwrap_or(false)
    }

    pub(super) fn is_running(&self, task: TaskIdx) -> bool {
        self.runs.borrow()[task].running.is_some()
    }

    pub(super) fn mark_all_stopping(&self) {
        for run in self.runs.borrow_mut().0.iter_mut() {
            if let Some(stopping) = &mut run.running {
                *stopping = true;
            }
        }
    }

    pub(super) fn running(&self) -> Vec<TaskIdx> {
        let runs = self.runs.borrow();
        (0..runs.len())
            .map(TaskIdx::new)
            .filter(|&t| runs[t].running.is_some())
            .collect()
    }

    pub(super) fn times(&self, task: TaskIdx) -> (Option<f64>, Option<f64>) {
        self.runs.borrow()[task].times
    }

    pub(super) fn stamp_start(&self, tasks: &[TaskIdx], at: f64) {
        let mut runs = self.runs.borrow_mut();
        for &t in tasks {
            runs[t].times.0 = Some(at);
        }
    }

    /// Stamps an end, unless one was stamped already
    pub(super) fn stamp_end(&self, task: TaskIdx, at: f64) {
        self.runs.borrow_mut()[task].times.1.get_or_insert(at);
    }

    /// Stamps the end of a task Rust stopped, which JS hears with `endTasks`
    pub(super) fn stamp_stopped(&self, task: TaskIdx, at: f64) {
        let run = &mut self.runs.borrow_mut()[task];
        run.times.1 = Some(at);
        run.stopped_at = true;
    }

    /// A batch worker's times for a task, which JS's `Task` gets at `endTasks`
    pub(super) fn set_reported(&self, task: TaskIdx, start: Option<f64>, end: Option<f64>) {
        let run = &mut self.runs.borrow_mut()[task];
        run.times = (start, end);
        run.reported_times = true;
    }

    /// The times JS has yet to hear for `task`: its start if a worker reported
    /// it, and its end, which defaults to now as `endTime ??= now` does
    pub(super) fn take_reported(&self, task: TaskIdx) -> Option<(Option<Option<f64>>, f64)> {
        let run = &mut self.runs.borrow_mut()[task];
        let stopped = std::mem::take(&mut run.stopped_at);
        let reported = std::mem::take(&mut run.reported_times);
        if !stopped && !reported {
            return None;
        }
        let end_time = *run.times.1.get_or_insert_with(now_ms);
        Some((reported.then_some(run.times.0), end_time))
    }

    pub(super) fn start_ending(&self, tasks: &[TaskIdx]) {
        let mut runs = self.runs.borrow_mut();
        for &t in tasks {
            runs[t].ending = true;
        }
    }

    pub(super) fn finish_ending(&self, tasks: &[TaskIdx]) {
        let mut runs = self.runs.borrow_mut();
        for &t in tasks {
            runs[t].ending = false;
        }
    }

    pub(super) fn is_ending(&self, task: TaskIdx) -> bool {
        self.runs.borrow()[task].ending
    }
}
