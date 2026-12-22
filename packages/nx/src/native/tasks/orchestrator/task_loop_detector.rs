//! A task that invokes itself, found through the invocation tracker's db

use super::*;

/// Diagnostic only: a db failure never fails the run
pub(super) struct TaskLoopDetector {
    tracker: Option<TaskInvocationTracker>,
    graph: Arc<IndexedTaskGraph>,
    statics: Rc<PerTask<TaskStatic>>,
    pid: u32,
    registered: RefCell<HashSet<TaskIdx>>,
}

impl TaskLoopDetector {
    pub(super) fn new(
        tracker: Option<TaskInvocationTracker>,
        graph: Arc<IndexedTaskGraph>,
        statics: Rc<PerTask<TaskStatic>>,
    ) -> Self {
        Self {
            tracker,
            graph,
            statics,
            pid: std::process::id(),
            registered: RefCell::default(),
        }
    }

    pub(super) fn cleanup_stale(&self) -> anyhow::Result<()> {
        match &self.tracker {
            Some(tracker) => tracker.cleanup_stale(),
            None => Ok(()),
        }
    }

    /// Registers `task`, once, and returns the chain of tasks it loops through
    pub(super) fn detect(&self, task: TaskIdx) -> Option<Vec<String>> {
        let tracker = self.tracker.as_ref()?;
        if self.registered.borrow().contains(&task) {
            return None;
        }
        let chain = tracker
            .register_task(
                self.pid,
                self.graph.id(task).to_string(),
                self.statics[task].overrides_hash.clone(),
            )
            .ok()?;
        match chain {
            None => {
                self.registered.borrow_mut().insert(task);
                None
            }
            Some(chain) => Some(chain.into_iter().map(|r| r.task_id).collect()),
        }
    }

    pub(super) fn release(&self, task: TaskIdx) {
        if !self.registered.borrow_mut().remove(&task) {
            return;
        }
        if let Some(tracker) = &self.tracker {
            // A leftover row is swept as stale
            let _ = tracker.unregister_task(self.pid, self.graph.id(task).to_string());
        }
    }
}

impl Orchestrator {
    pub(super) async fn check_task_invocation_loop(&self, idx: TaskIdx) -> anyhow::Result<()> {
        if let Some(chain) = self.loop_detector.detect(idx) {
            self.calls()
                .report_invocation_loop(&chain, &self.graph[idx])
                .await?;
        }
        Ok(())
    }
}
