//! What each task ended as, and when it started and ended

use super::*;

#[derive(Default)]
pub(super) struct ResultState {
    pub(super) completed: HashMap<TaskIdx, TaskStatus>,
    completed_order: Vec<TaskIdx>,
    /// Each task's start and end, as its JS `Task` carries them
    pub(super) times: HashMap<TaskIdx, (Option<f64>, Option<f64>)>,
    /// Tasks a batch worker reported times for, until `endTasks` hands JS `times`
    pub(super) reported_times: HashSet<TaskIdx>,
    /// Tasks Rust stopped, until `endTasks` hands JS their `times`' end
    pub(super) stopped_at: HashSet<TaskIdx>,
    /// Finished tasks whose `endTasks` is in flight with `postRunSteps`
    ending: HashSet<TaskIdx>,
}

#[derive(Default)]
pub(super) struct TaskResults(RefCell<ResultState>);

impl TaskResults {
    pub(super) fn status(&self, task: TaskIdx) -> Option<TaskStatus> {
        self.0.borrow().completed.get(&task).copied()
    }

    pub(super) fn is_completed(&self, task: TaskIdx) -> bool {
        self.0.borrow().completed.contains_key(&task)
    }

    pub(super) fn record(&self, task: TaskIdx, status: TaskStatus) {
        let mut st = self.0.borrow_mut();
        if st.completed.insert(task, status).is_none() {
            st.completed_order.push(task);
        }
    }

    /// Each completed task's status, in completion order
    pub(super) fn in_order(&self) -> Vec<(TaskIdx, TaskStatus)> {
        let st = self.0.borrow();
        st.completed_order
            .iter()
            .map(|&t| (t, st.completed[&t]))
            .collect()
    }

    pub(super) fn times(&self, task: TaskIdx) -> (Option<f64>, Option<f64>) {
        self.0
            .borrow()
            .times
            .get(&task)
            .copied()
            .unwrap_or_default()
    }

    pub(super) fn stamp_start(&self, tasks: &[TaskIdx], at: f64) {
        let mut st = self.0.borrow_mut();
        for &t in tasks {
            st.times.entry(t).or_default().0 = Some(at);
        }
    }

    /// Stamps an end, unless one was stamped already
    pub(super) fn stamp_end(&self, task: TaskIdx, at: f64) {
        self.0
            .borrow_mut()
            .times
            .entry(task)
            .or_default()
            .1
            .get_or_insert(at);
    }

    /// Stamps the end of a task Rust stopped, which JS hears with `endTasks`
    pub(super) fn stamp_stopped(&self, task: TaskIdx, at: f64) {
        let mut st = self.0.borrow_mut();
        st.times.entry(task).or_default().1 = Some(at);
        st.stopped_at.insert(task);
    }

    /// A batch worker's times for a task, which JS's `Task` gets at `endTasks`
    pub(super) fn set_reported(&self, task: TaskIdx, start: Option<f64>, end: Option<f64>) {
        let mut st = self.0.borrow_mut();
        st.times.insert(task, (start, end));
        st.reported_times.insert(task);
    }

    /// The times JS has yet to hear for `task`: its start if a worker reported
    /// it, and its end, which defaults to now as `endTime ??= now` does
    pub(super) fn take_reported(&self, task: TaskIdx) -> Option<(Option<Option<f64>>, f64)> {
        let mut st = self.0.borrow_mut();
        let stopped = st.stopped_at.remove(&task);
        let reported = st.reported_times.remove(&task);
        if !stopped && !reported {
            return None;
        }
        let times = st.times.entry(task).or_default();
        let end_time = *times.1.get_or_insert_with(now_ms);
        Some((reported.then_some(times.0), end_time))
    }

    pub(super) fn start_ending(&self, tasks: &[TaskIdx]) {
        self.0.borrow_mut().ending.extend(tasks.iter().copied());
    }

    pub(super) fn finish_ending(&self, tasks: &[TaskIdx]) {
        let mut st = self.0.borrow_mut();
        for t in tasks {
            st.ending.remove(t);
        }
    }

    pub(super) fn is_ending(&self, task: TaskIdx) -> bool {
        self.0.borrow().ending.contains(&task)
    }

    #[cfg(test)]
    pub(super) fn state(&self) -> std::cell::RefMut<'_, ResultState> {
        self.0.borrow_mut()
    }
}
