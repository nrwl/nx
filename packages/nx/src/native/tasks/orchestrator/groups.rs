//! The TUI groups tasks run in: one slot per parallel worker, then overflow

use std::cell::{Cell, RefCell};

pub(super) struct Groups {
    parallel: usize,
    /// Whether each group is taken
    taken: RefCell<Vec<bool>>,
    overflow_start: Cell<usize>,
}

impl Groups {
    pub(super) fn new(parallel: usize) -> Self {
        Self {
            parallel,
            taken: RefCell::default(),
            overflow_start: Cell::new(0),
        }
    }

    pub(super) fn set_overflow_start(&self, start: usize) {
        self.overflow_start.set(start);
    }

    pub(super) fn close(&self) -> usize {
        let mut taken = self.taken.borrow_mut();
        for i in 0..self.parallel {
            if !taken.get(i).copied().unwrap_or(false) {
                set(&mut taken, i, true);
                return i;
            }
        }
        // Workers and a cache round can take every slot. Ids past the
        // continuous range only add lanes to the `NX_PROFILE` trace
        let mut i = self.overflow_start.get();
        loop {
            if !taken.get(i).copied().unwrap_or(false) {
                set(&mut taken, i, true);
                return i;
            }
            i += 1;
        }
    }

    pub(super) fn open(&self, id: usize) {
        set(&mut self.taken.borrow_mut(), id, false);
    }
}

fn set(groups: &mut Vec<bool>, i: usize, value: bool) {
    if groups.len() <= i {
        groups.resize(i + 1, false);
    }
    groups[i] = value;
}
