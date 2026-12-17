//! Hashing tasks, in Rust or through the host

use super::*;
use crate::native::tasks::hashing::task_hashing::DetailsRow;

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
        let st = self.state.borrow();
        schedule
            .scheduled_tasks()
            .iter()
            .copied()
            .filter(|&t| {
                !self.hashes.is_hashed(t)
                    && !self.hashes.is_requested(t)
                    && self
                        .graph
                        .deps(t, EdgeKind::Dependency)
                        .all(|d| st.completed.contains_key(&d))
            })
            .collect()
    }

    pub(super) fn has_unresolved_cacheable_task(&self) -> bool {
        let schedule = self.schedule.borrow();
        let st = self.state.borrow();
        schedule.scheduled_tasks().iter().any(|&t| {
            let task = &self.graph[t];
            !task.is_continuous()
                && task.cache
                && (!self.hashes.is_hashed(t)
                    || self
                        .hashes
                        .hash_is(t, |h| !st.cache_missed_hashes.contains(h)))
        })
    }

    pub(in crate::native::tasks::orchestrator) async fn hash_tasks(
        &self,
        tasks: &[TaskIdx],
        rehash: bool,
    ) -> anyhow::Result<()> {
        let start = now_ms();
        let hashed = self.hash_tasks_in_js_or_rust(tasks, rehash).await;
        if let Some(life_cycles) = &self.config.life_cycles {
            life_cycles.hashed(start, now_ms());
        }
        hashed
    }

    pub(super) async fn hash_tasks_in_js_or_rust(
        &self,
        tasks: &[TaskIdx],
        rehash: bool,
    ) -> anyhow::Result<()> {
        let (rust, js): (Vec<TaskIdx>, Vec<TaskIdx>) = tasks
            .iter()
            .partition(|&&t| self.hashing.is_some() && self.statics[t].command_hash.is_some());
        let in_js = async {
            if js.is_empty() {
                return Ok(());
            }
            let hashes = self.calls().hash_tasks(&self.ids(&js), rehash).await?;
            for &t in &js {
                self.hashes.set(t, hashes.get(self.graph.id(t)).cloned());
            }
            Ok(())
        };
        let (in_js, in_rust) = futures::join!(in_js, self.hash_in_rust(&rust, rehash));
        in_js.and(in_rust)
    }

    /// JS takes the results; planning and hashing run here
    pub(super) async fn hash_in_rust(&self, tasks: &[TaskIdx], rehash: bool) -> anyhow::Result<()> {
        let to_hash: Vec<TaskIdx> = tasks
            .iter()
            .copied()
            .filter(|&t| rehash || !self.hashes.is_hashed(t))
            .collect();
        let Some(hashing) = self.hashing.clone().filter(|_| !to_hash.is_empty()) else {
            return Ok(());
        };
        self.load_task_envs(&to_hash).await;
        // As `getTaskSpecificEnv` throws out of JS's coordinator loop
        let envs = to_hash
            .iter()
            .map(|&t| self.task_env(t).map_err(|e| anyhow!(e)))
            .collect::<anyhow::Result<Vec<_>>>()?;
        let ids = self.ids(&to_hash);
        let collect_inputs = self.config.collect_task_inputs;
        let details = Arc::clone(&hashing);
        let mut partial = blocking(move || {
            let envs = ids
                .iter()
                .cloned()
                .zip(envs.iter().map(|e| e.to_map()))
                .collect();
            hashing.hash(ids, envs, collect_inputs)
        })
        .await?;
        let mut inputs = vec![];
        let hashed = to_hash
            .iter()
            .map(|&t| {
                let id = self.graph.id(t);
                let hash = partial
                    .remove(id)
                    .ok_or_else(|| anyhow!("The native hasher returned no hash for {id}"))?;
                if let Some(task_inputs) = hash.inputs {
                    inputs.push(TaskInputInfo {
                        task_id: id.to_string(),
                        inputs: task_inputs,
                    });
                }
                let (value, command) = match hash.command {
                    Some(command) => (hash.value, command),
                    None => {
                        let command = self.statics[t].command_hash.clone().unwrap_or_default();
                        // `createHashDetails`
                        let value = hash_array(vec![Some(hash.value), Some(command.clone())]);
                        (value, command)
                    }
                };
                Ok(HashedTask {
                    task_id: id.to_string(),
                    value,
                    command,
                    details: hash.details,
                })
            })
            .collect::<anyhow::Result<Vec<_>>>()?;
        self.calls().set_task_hashes(&hashed).await?;
        let rows = to_hash
            .iter()
            .zip(&hashed)
            .map(|(&t, h)| {
                let target = &self.graph[t].target;
                DetailsRow {
                    hash: h.value.clone(),
                    project: target.project.clone(),
                    target: target.target.clone(),
                    configuration: target.configuration.clone(),
                }
            })
            .collect();
        blocking(move || details.record_details(rows)).await?;
        futures::future::try_join_all(inputs.into_iter().map(|info| self.host.task_inputs(info)))
            .await?;
        for (&t, hashed) in to_hash.iter().zip(hashed) {
            self.hashes.set(t, Some(hashed.value));
        }
        Ok(())
    }
}
