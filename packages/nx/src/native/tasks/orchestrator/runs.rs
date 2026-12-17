//! Where each task is in its run, one record per task

use super::*;

/// One task's run. Its facts overlap: a task skipped while its process is
/// planned is both running and done
#[derive(Clone, Default, Debug)]
pub(super) struct TaskRun {
    /// Its process runs on a worker here; whether a stop asked it to end
    pub(super) running: Option<bool>,
    /// Finished; its `endTasks` is in flight with `postRunSteps`
    pub(super) ending: bool,
    pub(super) status: Option<TaskStatus>,
    /// Its start and end, as its JS `Task` carries them
    pub(super) times: (Option<f64>, Option<f64>),
    /// A batch worker reported its times, until `endTasks` hands JS `times`
    pub(super) reported_times: bool,
    /// Rust stopped it, until `endTasks` hands JS its `times`' end
    pub(super) stopped_at: bool,
}

pub(super) struct TaskRuns {
    runs: RefCell<PerTask<TaskRun>>,
    completed_order: RefCell<Vec<TaskIdx>>,
}

impl TaskRuns {
    pub(super) fn new(tasks: usize) -> Self {
        Self {
            runs: RefCell::new((0..tasks).map(|_| TaskRun::default()).collect()),
            completed_order: RefCell::default(),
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

    #[cfg(test)]
    pub(super) fn get(&self, task: TaskIdx) -> TaskRun {
        self.runs.borrow()[task].clone()
    }

    #[cfg(test)]
    pub(super) fn edit(&self, task: TaskIdx, edit: impl FnOnce(&mut TaskRun)) {
        edit(&mut self.runs.borrow_mut()[task]);
    }
}
