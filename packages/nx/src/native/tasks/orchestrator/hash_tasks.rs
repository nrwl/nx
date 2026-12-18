//! Each task's hash, and which tasks the loop hashes next

use super::*;

/// Each task's hash, and the `processTask` that hashes and schedules it
pub(super) struct TaskHashes {
    hashes: RefCell<PerTask<Option<String>>>,
    processed: RefCell<HashMap<TaskIdx, SharedHash>>,
    /// Sent to step 1's `hashTasks`, so it asks once per task
    requested: RefCell<HashSet<TaskIdx>>,
}

impl TaskHashes {
    pub(super) fn new(hashes: PerTask<Option<String>>) -> Self {
        Self {
            hashes: RefCell::new(hashes),
            processed: RefCell::default(),
            requested: RefCell::default(),
        }
    }

    pub(super) fn get(&self, task: TaskIdx) -> Option<String> {
        self.hashes.borrow()[task].clone()
    }

    pub(super) fn is_hashed(&self, task: TaskIdx) -> bool {
        self.hashes.borrow()[task].is_some()
    }

    /// Whether `task` has a hash that `matches`
    pub(super) fn hash_is(&self, task: TaskIdx, matches: impl FnOnce(&str) -> bool) -> bool {
        self.hashes.borrow()[task].as_deref().is_some_and(matches)
    }

    pub(super) fn set(&self, task: TaskIdx, hash: Option<String>) {
        self.hashes.borrow_mut()[task] = hash;
    }

    pub(super) fn request(&self, tasks: &[TaskIdx]) {
        self.requested.borrow_mut().extend(tasks.iter().copied());
    }

    fn is_requested(&self, task: TaskIdx) -> bool {
        self.requested.borrow().contains(&task)
    }

    pub(super) fn processed(&self, task: TaskIdx) -> Option<SharedHash> {
        self.processed.borrow().get(&task).cloned()
    }

    pub(super) fn is_processed(&self, task: TaskIdx) -> bool {
        self.processed.borrow().contains_key(&task)
    }

    pub(super) fn set_processed(&self, task: TaskIdx, processed: SharedHash) {
        self.processed.borrow_mut().insert(task, processed);
    }
}

impl Orchestrator {
    /// Scheduled tasks with no hash yet whose dependencies have all completed
    pub(super) fn batch_hashable_tasks(&self) -> Vec<TaskIdx> {
        let schedule = self.schedule.borrow();
        schedule
            .scheduled_tasks()
            .iter()
            .copied()
            .filter(|&t| {
                !self.processor.hashes.is_hashed(t)
                    && !self.processor.hashes.is_requested(t)
                    && self
                        .graph
                        .deps(t, EdgeKind::Dependency)
                        .all(|d| self.runs.is_completed(d))
            })
            .collect()
    }

    pub(super) fn has_unresolved_cacheable_task(&self) -> bool {
        let schedule = self.schedule.borrow();
        schedule.scheduled_tasks().iter().any(|&t| {
            let task = &self.graph[t];
            !task.is_continuous()
                && task.cache
                && (!self.processor.hashes.is_hashed(t)
                    || (self.processor.hashes).hash_is(t, |h| !self.cache_state.missed(h)))
        })
    }

    /// Hashes `tasks` and fails on its own each that fails to hash, which
    /// skips its dependents. Resolves to the failed tasks' results.
    pub(in crate::native::tasks::orchestrator) async fn hash_or_fail_each(
        self: &Rc<Self>,
        tasks: &[TaskIdx],
        do_not_skip_cache: bool,
        group_id: usize,
    ) -> anyhow::Result<Vec<TaskResult>> {
        let failed = self.processor.hash_failures(tasks, false).await;
        let mut results = vec![];
        for &t in tasks {
            let Some(message) = failed.get(&t) else {
                continue;
            };
            if self.is_completed(t) {
                continue;
            }
            self.fail_task_before_start(t, group_id, message, do_not_skip_cache)
                .await?;
            results.push(TaskResult {
                task_id: self.id(t),
                status: TaskStatus::Failure,
                code: 1,
                terminal_output: Some(message.clone()),
            });
        }
        Ok(results)
    }
}
