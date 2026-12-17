//! The discrete tasks running as workers, and the slots they hold

use super::*;

#[derive(Default)]
struct WorkerState {
    pending: HashMap<u64, SharedUnit>,
    /// Group of each worker that may give its slot back early, until it does
    slots: HashMap<TaskIdx, usize>,
    /// Pending workers that gave their slot back and only finish post-run steps
    finishing: usize,
    next_id: u64,
    /// Running discrete tasks and whether they are being stopped
    running: HashMap<TaskIdx, bool>,
    exit_handled: HashMap<TaskIdx, SharedUnit>,
}

#[derive(Default)]
pub(super) struct Workers(RefCell<WorkerState>);

impl Workers {
    /// A new worker's id; one that `may_free_early` holds `group_id` until it does
    pub(super) fn next_id(&self, task: TaskIdx, group_id: usize, may_free_early: bool) -> u64 {
        let mut st = self.0.borrow_mut();
        st.next_id += 1;
        if may_free_early {
            st.slots.insert(task, group_id);
        }
        st.next_id
    }

    pub(super) fn add(&self, worker_id: u64, worker: SharedUnit) {
        self.0.borrow_mut().pending.insert(worker_id, worker);
    }

    /// Removes a finished worker. Whether it still held its slot
    pub(super) fn finish(&self, worker_id: u64, task: TaskIdx, may_free_early: bool) -> bool {
        let mut st = self.0.borrow_mut();
        let held_slot = !may_free_early || st.slots.remove(&task).is_some();
        if !held_slot {
            st.finishing -= 1;
        }
        st.pending.remove(&worker_id);
        held_slot
    }

    /// Gives `task`'s slot back before its worker finishes; its group, if it held one
    pub(super) fn free_slot(&self, task: TaskIdx) -> Option<usize> {
        let mut st = self.0.borrow_mut();
        let group_id = st.slots.remove(&task)?;
        st.finishing += 1;
        Some(group_id)
    }

    pub(super) fn pending(&self) -> Vec<SharedUnit> {
        self.0.borrow().pending.values().cloned().collect()
    }

    pub(super) fn none_pending(&self) -> bool {
        self.0.borrow().pending.is_empty()
    }

    pub(super) fn has_free_slot(&self, parallelism: usize) -> bool {
        let st = self.0.borrow();
        st.pending.len() - st.finishing < parallelism
    }

    pub(super) fn start_running(&self, task: TaskIdx) {
        self.0.borrow_mut().running.insert(task, false);
    }

    /// Whether it was being stopped
    pub(super) fn stop_running(&self, task: TaskIdx) -> bool {
        self.0.borrow_mut().running.remove(&task).unwrap_or(false)
    }

    pub(super) fn is_running(&self, task: TaskIdx) -> bool {
        self.0.borrow().running.contains_key(&task)
    }

    pub(super) fn mark_all_stopping(&self) {
        for stopping in self.0.borrow_mut().running.values_mut() {
            *stopping = true;
        }
    }

    pub(super) fn running(&self) -> Vec<TaskIdx> {
        self.0.borrow().running.keys().copied().collect()
    }

    pub(super) fn set_exit_handled(&self, task: TaskIdx, exit_handled: SharedUnit) {
        self.0.borrow_mut().exit_handled.insert(task, exit_handled);
    }

    pub(super) fn remove_exit_handled(&self, task: TaskIdx) {
        self.0.borrow_mut().exit_handled.remove(&task);
    }

    pub(super) fn exits_handled(&self) -> Vec<SharedUnit> {
        self.0.borrow().exit_handled.values().cloned().collect()
    }
}
