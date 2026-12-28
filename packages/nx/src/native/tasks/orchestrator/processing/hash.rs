//! Hashing tasks, in Rust or through the host

use super::*;
use crate::native::tasks::hashing::task_hashing::DetailsRow;

impl TaskProcessor {
    /// Each task that failed to hash, with its error; a whole batch's failure
    /// is the error of each task it left unhashed
    pub(in crate::native::tasks::orchestrator) async fn hash_failures(
        &self,
        tasks: &[TaskIdx],
        rehash: bool,
    ) -> HashMap<TaskIdx, String> {
        match self.hash_tasks(tasks, rehash).await {
            Ok(failed) => failed,
            Err(e) => {
                let e = format!("{e:#}");
                tasks
                    .iter()
                    .filter(|&&t| rehash || !self.hashes.is_hashed(t))
                    .map(|&t| (t, e.clone()))
                    .collect()
            }
        }
    }

    /// Each task that failed to hash, with its error. Fails only when the
    /// whole batch fails.
    pub(in crate::native::tasks::orchestrator) async fn hash_tasks(
        &self,
        tasks: &[TaskIdx],
        rehash: bool,
    ) -> anyhow::Result<HashMap<TaskIdx, String>> {
        let start = now_ms();
        let hashed = self.hash_tasks_in_js_or_rust(tasks, rehash).await;
        self.life_cycles.hashed(start, now_ms());
        hashed
    }

    pub(super) async fn hash_tasks_in_js_or_rust(
        &self,
        tasks: &[TaskIdx],
        rehash: bool,
    ) -> anyhow::Result<HashMap<TaskIdx, String>> {
        let (rust, js): (Vec<TaskIdx>, Vec<TaskIdx>) = tasks
            .iter()
            .partition(|&&t| self.hashing.is_some() && self.statics[t].command_hash.is_some());
        let in_js = async {
            let mut failed = HashMap::new();
            if js.is_empty() {
                return anyhow::Ok(failed);
            }
            let hashed = self.calls().hash_tasks(&self.ids(&js), rehash).await?;
            for &t in &js {
                let id = self.graph.id(t);
                if let Some(e) = hashed.errors.get(id) {
                    failed.insert(t, e.clone());
                }
                self.hashes.set(t, hashed.hashes.get(id).cloned());
            }
            anyhow::Ok(failed)
        };
        let (in_js, in_rust) = futures::join!(in_js, self.hash_in_rust(&rust, rehash));
        let mut failed = in_js?;
        failed.extend(in_rust?);
        Ok(failed)
    }

    /// JS takes the results; planning and hashing run here
    pub(super) async fn hash_in_rust(
        &self,
        tasks: &[TaskIdx],
        rehash: bool,
    ) -> anyhow::Result<HashMap<TaskIdx, String>> {
        let to_hash: Vec<TaskIdx> = tasks
            .iter()
            .copied()
            .filter(|&t| rehash || !self.hashes.is_hashed(t))
            .collect();
        let mut failed = HashMap::new();
        let Some(hashing) = self.hashing.clone().filter(|_| !to_hash.is_empty()) else {
            return Ok(failed);
        };
        self.load_task_envs(&to_hash).await;
        let mut envs = vec![];
        let to_hash: Vec<TaskIdx> = to_hash
            .into_iter()
            .filter(|&t| match self.task_env(t) {
                Ok(env) => {
                    envs.push(env);
                    true
                }
                Err(e) => {
                    failed.insert(t, e);
                    false
                }
            })
            .collect();
        if to_hash.is_empty() {
            return Ok(failed);
        }
        let ids = self.ids(&to_hash);
        let collect_inputs = self.collect_task_inputs;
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
        let mut hashed_tasks = vec![];
        let hashed = to_hash
            .iter()
            .filter_map(|&t| {
                let id = self.graph.id(t);
                let hash = match partial.remove(id) {
                    Some(Ok(hash)) => hash,
                    Some(Err(e)) => {
                        failed.insert(t, e);
                        return None;
                    }
                    None => {
                        return Some(Err(anyhow!("The native hasher returned no hash for {id}")));
                    }
                };
                hashed_tasks.push(t);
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
                Some(Ok(HashedTask {
                    task_id: id.to_string(),
                    value,
                    command,
                    details: (!self.skip_hash_details).then_some(hash.details),
                }))
            })
            .collect::<anyhow::Result<Vec<_>>>()?;
        self.calls().set_task_hashes(&hashed).await?;
        let rows = hashed_tasks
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
        for (&t, hashed) in hashed_tasks.iter().zip(hashed) {
            self.hashes.set(t, Some(hashed.value));
        }
        Ok(failed)
    }
}
