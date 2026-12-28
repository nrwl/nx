//! Getting a scheduled task ready to run, as `processTask` does: its env, its
//! hash and `scheduleTask`, while it waits for a slot

use super::*;

mod hash;

/// Gets tasks ready to run: reads their env and hashes them. Holds no
/// orchestrator, as the launcher does not.
pub(super) struct TaskProcessor {
    host: Rc<dyn Host>,
    life_cycles: Rc<CompositeLifeCycle>,
    graph: Arc<IndexedTaskGraph>,
    statics: Rc<PerTask<TaskStatic>>,
    /// Without one, every task hashes through the host
    hashing: Option<Arc<dyn TaskHashing>>,
    collect_task_inputs: bool,
    skip_hash_details: bool,
    envs: Arc<TaskEnvs>,
    pub(super) hashes: TaskHashes,
    background: Rc<BackgroundJobs>,
}

impl TaskProcessor {
    #[allow(clippy::too_many_arguments)]
    pub(super) fn new(
        host: Rc<dyn Host>,
        life_cycles: Rc<CompositeLifeCycle>,
        graph: Arc<IndexedTaskGraph>,
        statics: Rc<PerTask<TaskStatic>>,
        hashing: Option<Arc<dyn TaskHashing>>,
        collect_task_inputs: bool,
        skip_hash_details: bool,
        envs: Arc<TaskEnvs>,
        background: Rc<BackgroundJobs>,
    ) -> Self {
        let hashes = TaskHashes::new(graph.tasks().map(|t| t.hash.clone()).collect());
        Self {
            host,
            life_cycles,
            graph,
            statics,
            hashing,
            collect_task_inputs,
            skip_hash_details,
            envs,
            hashes,
            background,
        }
    }

    fn calls(&self) -> HostCalls<'_> {
        HostCalls(&*self.host)
    }

    fn ids(&self, tasks: &[TaskIdx]) -> Vec<String> {
        tasks
            .iter()
            .map(|&t| self.graph.id(t).to_string())
            .collect()
    }

    /// A task's env, once `load_task_envs` read it
    fn task_env(&self, task: TaskIdx) -> Result<Arc<task_env::TaskEnv>, String> {
        let missing = || Err(format!("No env was read for {}", self.graph.id(task)));
        self.envs.get(task).unwrap_or_else(missing)
    }

    /// Reads the env of each task that has none yet, off this thread
    pub(super) async fn load_task_envs(&self, tasks: &[TaskIdx]) {
        let missing: Vec<(TaskIdx, DotEnvTarget)> = (self.envs.missing(tasks).into_iter())
            .map(|t| {
                let owner = self.statics[t].env_owner_target.as_ref();
                (t, DotEnvTarget::new(&self.graph[t], owner))
            })
            .collect();
        if missing.is_empty() {
            return;
        }
        let order: Vec<TaskIdx> = missing.iter().map(|(t, _)| *t).collect();
        let envs = Arc::clone(&self.envs);
        if let Err(e) = blocking(move || Ok(envs.load(missing))).await {
            for t in order {
                self.envs.record(t, Err(e.to_string()));
            }
        }
    }

    pub fn process_tasks(self: &Rc<Self>, tasks: &[TaskIdx]) {
        let pending: Vec<TaskIdx> = {
            let mut seen = HashSet::new();
            tasks
                .iter()
                .copied()
                .filter(|&t| !self.hashes.is_processed(t) && seen.insert(t))
                .collect()
        };
        if pending.is_empty() {
            return;
        }
        let this = Rc::clone(self);
        let tasks = pending.clone();
        // `processTask`: hashes a task that has no hash yet, then fires
        // `scheduleTask`. Each task's error, if any; `Shared` clones it per awaiter
        let batch = self.background.shared(async move {
            this.load_task_envs(&tasks).await;
            // JS's `processTask` would expand a failed env forever
            let ready: Vec<TaskIdx> = tasks
                .iter()
                .copied()
                .filter(|&t| this.task_env(t).is_ok())
                .collect();
            let unhashed: Vec<TaskIdx> = ready
                .iter()
                .copied()
                .filter(|&t| !this.hashes.is_hashed(t))
                .collect();
            let mut failed: HashMap<TaskIdx, String> = HashMap::new();
            if !unhashed.is_empty() {
                failed.extend(this.hash_failures(&unhashed, false).await);
            }
            let scheduled = ready.into_iter().filter(|t| !failed.contains_key(t));
            let scheduled = join_all(scheduled.map(|t| {
                let this = &this;
                let ids = [this.graph.id(t).to_string()];
                async move { (t, this.life_cycles.schedule_tasks(&ids).await) }
            }))
            .await;
            for (t, result) in scheduled {
                if let Err(e) = result {
                    failed.insert(t, e.to_string());
                }
            }
            Rc::new(failed)
        });
        for idx in pending {
            let this = Rc::clone(self);
            let batch = batch.clone();
            let processed = self.background.shared(async move {
                let failed = batch.await;
                // `processTask` reads the env before it hashes
                this.task_env(idx)?;
                if let Some(error) = failed.get(&idx) {
                    return Err(error.clone());
                }
                Ok(this.hashes.get(idx))
            });
            self.hashes.set_processed(idx, processed);
        }
    }

    /// Awaits a task's `processTask`, if it was processed
    pub(super) async fn processed(&self, idx: TaskIdx) -> anyhow::Result<()> {
        let processed = self.hashes.processed(idx);
        if let Some(processed) = processed {
            processed.await.map_err(|e| anyhow!(e))?;
        }
        Ok(())
    }
}
