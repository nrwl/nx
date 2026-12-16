//! Port of `applyFromCacheOrRunBatch` and its waves. `batch_worker` runs the
//! worker, and `batch_output` renders what it reports.

use std::collections::{HashMap, HashSet};
use std::rc::Rc;

use futures::FutureExt;

use crate::native::tasks::types::TaskGraphEdge;

use super::super::Orchestrator;
use super::super::host::{BatchEnd, BatchFork, EdgePayload, ForkJson, TaskResult, TaskStatus};
use super::super::output::Entry;
use crate::native::tasks::graph::{IndexedTaskGraph, TaskIdx};
use crate::native::tasks::schedule::ScheduledBatch;

pub(super) mod output;
pub(super) mod worker;
use crate::native::tui::lifecycle::{BatchInfo, BatchStatus};

/// `mintBatchCapturePath`'s key: unique within the process and across runs
fn batch_capture_key(batch_id: &str) -> String {
    static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let mut name = String::with_capacity(batch_id.len());
    for c in batch_id.chars() {
        match c.is_ascii_alphanumeric() {
            true => name.push(c),
            false if !name.ends_with('-') => name.push('-'),
            false => {}
        }
    }
    let seq = SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1;
    let nonce: [u8; 4] = rand::random();
    let nonce: String = nonce.iter().map(|b| format!("{b:02x}")).collect();
    format!("{name}-{}-{seq}-{nonce}", std::process::id())
}

/// `Batch.taskGraph`: edges are aligned with `tasks`
#[derive(Debug, Clone)]
pub struct BatchGraph {
    pub id: String,
    pub executor_name: String,
    pub tasks: Vec<TaskIdx>,
    pub dependencies: Vec<Vec<TaskGraphEdge>>,
    pub continuous_dependencies: Vec<Vec<TaskGraphEdge>>,
    pub roots: Vec<TaskIdx>,
}

impl BatchGraph {
    pub fn from_scheduled(batch: ScheduledBatch) -> Self {
        Self {
            id: batch.id,
            executor_name: batch.executor_name,
            tasks: batch.tasks,
            dependencies: batch.dependencies,
            continuous_dependencies: batch.continuous_dependencies,
            roots: batch.roots,
        }
    }

    fn position(&self, graph: &IndexedTaskGraph, id: &str) -> Option<usize> {
        let idx = graph.idx(id)?;
        self.tasks.iter().position(|&t| t == idx)
    }

    /// `removeTasksFromTaskGraph`: roots become every task left without edges
    pub fn without(&self, graph: &IndexedTaskGraph, removed: &HashSet<TaskIdx>) -> Self {
        let keeps = |e: &TaskGraphEdge| graph.idx(&e.id).is_none_or(|t| !removed.contains(&t));
        let mut out = Self {
            id: self.id.clone(),
            executor_name: self.executor_name.clone(),
            tasks: vec![],
            dependencies: vec![],
            continuous_dependencies: vec![],
            roots: vec![],
        };
        for (i, &t) in self.tasks.iter().enumerate() {
            if removed.contains(&t) {
                continue;
            }
            let deps: Vec<TaskGraphEdge> = self.dependencies[i]
                .iter()
                .filter(|e| keeps(e))
                .cloned()
                .collect();
            let cont: Vec<TaskGraphEdge> = self.continuous_dependencies[i]
                .iter()
                .filter(|e| keeps(e))
                .cloned()
                .collect();
            if deps.is_empty() && cont.is_empty() {
                out.roots.push(t);
            }
            out.tasks.push(t);
            out.dependencies.push(deps);
            out.continuous_dependencies.push(cont);
        }
        out
    }

    /// `walkTaskGraph`'s waves of roots. They depend only on the graph, so
    /// they are worked out up front.
    pub fn levels(&self, graph: &IndexedTaskGraph) -> Vec<Vec<TaskIdx>> {
        let n = self.tasks.len();
        let mut in_degree: Vec<usize> = (0..n)
            .map(|i| self.dependencies[i].len() + self.continuous_dependencies[i].len())
            .collect();
        let mut reversed: Vec<Vec<usize>> = vec![vec![]; n];
        for edges in [&self.dependencies, &self.continuous_dependencies] {
            for (i, deps) in edges.iter().enumerate() {
                for dep in deps {
                    if let Some(d) = self.position(graph, &dep.id) {
                        reversed[d].push(i);
                    }
                }
            }
        }
        let mut levels = vec![];
        let mut current: Vec<usize> = self
            .roots
            .iter()
            .filter_map(|&t| self.tasks.iter().position(|&x| x == t))
            .collect();
        while !current.is_empty() {
            let mut next = vec![];
            for &i in &current {
                for &d in &reversed[i] {
                    in_degree[d] -= 1;
                    if in_degree[d] == 0 {
                        next.push(d);
                    }
                }
            }
            levels.push(current.iter().map(|&i| self.tasks[i]).collect());
            current = next;
        }
        levels
    }

    fn deps_of(&self, graph: &IndexedTaskGraph, t: TaskIdx) -> Vec<TaskIdx> {
        let i = self
            .tasks
            .iter()
            .position(|&x| x == t)
            .expect("a batch task");
        self.dependencies[i]
            .iter()
            .filter_map(|e| graph.idx(&e.id))
            .collect()
    }

    /// The `batchTaskGraph` `forkProcessForBatch` sends, as JSON: each task as
    /// `run_task_graph`, the pruned run task graph's JSON, holds it
    fn task_graph_json(
        &self,
        graph: &IndexedTaskGraph,
        run_task_graph: &str,
    ) -> Result<String, String> {
        #[derive(serde::Deserialize)]
        struct RunTasks<'a> {
            #[serde(borrow)]
            tasks: HashMap<String, &'a serde_json::value::RawValue>,
        }
        let run: RunTasks = serde_json::from_str(run_task_graph).map_err(|e| e.to_string())?;
        let id = |t: TaskIdx| serde_json::to_string(graph.id(t)).expect("a string");
        let edges = |all: &[Vec<TaskGraphEdge>]| {
            let by_task: Vec<String> = self
                .tasks
                .iter()
                .zip(all)
                .map(|(&t, edges)| {
                    let edges: Vec<EdgePayload> = edges.iter().map(Into::into).collect();
                    format!(
                        "{}:{}",
                        id(t),
                        serde_json::to_string(&edges).expect("edges")
                    )
                })
                .collect();
            format!("{{{}}}", by_task.join(","))
        };
        let mut tasks = Vec::with_capacity(self.tasks.len());
        for &t in &self.tasks {
            let json = run
                .tasks
                .get(graph.id(t))
                .ok_or_else(|| format!("{} is not in the task graph", graph.id(t)))?;
            tasks.push(format!("{}:{}", id(t), json.get()));
        }
        let roots: Vec<String> = self.roots.iter().map(|&t| id(t)).collect();
        Ok(format!(
            r#"{{"tasks":{{{}}},"dependencies":{},"continuousDependencies":{},"roots":[{}]}}"#,
            tasks.join(","),
            edges(&self.dependencies),
            edges(&self.continuous_dependencies),
            roots.join(",")
        ))
    }
}

/// What a wave restores from the cache and what it leaves to run
struct CachedWave {
    cached_results: Vec<TaskResult>,
    tasks_to_run: Vec<TaskIdx>,
    /// Run without a cache lookup; hashed again once their inputs exist
    rehash_after_run: HashSet<TaskIdx>,
}

impl Orchestrator {
    pub async fn apply_from_cache_or_run_batch(
        self: &Rc<Self>,
        do_not_skip_cache: bool,
        batch: BatchGraph,
        group_id: usize,
    ) -> anyhow::Result<Vec<TaskResult>> {
        if self.state.borrow().bailed || self.stop_requested() {
            return Ok(vec![]);
        }
        let task_ids = self.ids(&batch.tasks);
        if let Some(life_cycles) = &self.config.life_cycles {
            life_cycles.register_running_batch(&task_ids);
        }
        if let Some(tui) = &self.config.tui {
            let info = BatchInfo {
                executor_name: batch.executor_name.clone(),
                task_ids,
            };
            tui.register_running_batch(batch.id.clone(), info)?;
        }

        // Each wave restores or runs what it can; what is held back goes again
        let mut results = vec![];
        let mut wave = batch.clone();
        while !wave.tasks.is_empty() && !self.state.borrow().bailed && !self.stop_requested() {
            results.extend(
                self.run_batch_wave(do_not_skip_cache, &wave, group_id)
                    .await?,
            );
            let done: HashSet<TaskIdx> = wave
                .tasks
                .iter()
                .copied()
                .filter(|&t| self.is_completed(t))
                .collect();
            wave = wave.without(&self.graph, &done);
        }

        // Agents expect a result per task, including ones skipped outside a wave
        let returned: HashSet<String> = results.iter().map(|r| r.task_id.clone()).collect();
        for &t in &batch.tasks {
            if !returned.contains(self.graph.id(t))
                && self.state.borrow().completed.get(&t) == Some(&TaskStatus::Skipped)
            {
                results.push(TaskResult {
                    task_id: self.id(t),
                    status: TaskStatus::Skipped,
                    code: 1,
                    terminal_output: Some(String::new()),
                });
            }
        }

        // Once, after every wave: an earlier status would end the batch in the TUI
        let has_failures = batch.tasks.iter().any(|t| {
            matches!(
                self.state.borrow().completed.get(t),
                Some(TaskStatus::Failure | TaskStatus::Skipped)
            )
        });
        if let Some(tui) = &self.config.tui {
            let status = match has_failures {
                true => BatchStatus::Failure,
                false => BatchStatus::Success,
            };
            tui.set_batch_status(batch.id.clone(), status)?;
        }
        Ok(results)
    }

    async fn run_batch_wave(
        self: &Rc<Self>,
        do_not_skip_cache: bool,
        batch: &BatchGraph,
        group_id: usize,
    ) -> anyhow::Result<Vec<TaskResult>> {
        let CachedWave {
            cached_results,
            tasks_to_run,
            rehash_after_run,
        } = self
            .apply_batch_cached_results(batch, do_not_skip_cache, group_id)
            .await?;

        // A member skipped meanwhile (a dependency failed) must not run either
        let tasks_to_run: Vec<TaskIdx> = tasks_to_run
            .into_iter()
            .filter(|&t| !self.is_completed(t))
            .collect();
        if !tasks_to_run.is_empty() {
            self.schedule_tasks(&tasks_to_run).await?;
            self.pre_run_steps(&tasks_to_run, group_id).await?;
        }

        let mut batch_results = vec![];
        // Read again: a member can be skipped while the hooks above ran
        let run_ids: HashSet<TaskIdx> = tasks_to_run
            .iter()
            .copied()
            .filter(|&t| !self.is_completed(t))
            .collect();
        if !run_ids.is_empty() {
            let not_run: HashSet<TaskIdx> = batch
                .tasks
                .iter()
                .copied()
                .filter(|t| !run_ids.contains(t))
                .collect();
            let run_graph = batch.without(&self.graph, &not_run);
            for &t in &run_graph.tasks {
                self.check_task_invocation_loop(t).await?;
            }
            batch_results = if self.stop_requested() {
                // Cleanup already ran, so a worker forked now would never be
                // killed; report what a killed worker reports
                self.stopped_batch_results(&run_graph).await?
            } else {
                self.run_batch_worker(&run_graph).await?
            };

            // Re-hash tasks that read dep outputs: those outputs are now on disk
            let to_rehash: Vec<TaskIdx> = batch_results
                .iter()
                .filter(|r| matches!(r.status, TaskStatus::Success | TaskStatus::Failure))
                .filter_map(|r| self.graph.idx(&r.task_id))
                .filter(|t| rehash_after_run.contains(t))
                .collect();
            if !to_rehash.is_empty() {
                self.hash_tasks(&to_rehash, true).await?;
            }
        }

        if !batch_results.is_empty() {
            self.post_run_steps(&batch_results, do_not_skip_cache, group_id)
                .await?;
        }

        let mut results = cached_results;
        results.extend(batch_results);
        Ok(results)
    }

    async fn apply_batch_cached_results(
        self: &Rc<Self>,
        batch: &BatchGraph,
        do_not_skip_cache: bool,
        group_id: usize,
    ) -> anyhow::Result<CachedWave> {
        let mut cached_results = vec![];
        let mut rehash_after_run = HashSet::new();

        if !do_not_skip_cache {
            // Only hashed, so startTasks has hashes
            self.hash_tasks(&batch.tasks, false).await?;
            return Ok(CachedWave {
                cached_results,
                tasks_to_run: batch.tasks.clone(),
                rehash_after_run,
            });
        }

        // In insertion order, like the Map it ports
        let mut to_run: Vec<TaskIdx> = vec![];
        let mut to_run_set: HashSet<TaskIdx> = HashSet::new();
        // Neither restored nor run in this wave; a later wave picks them up
        let mut held_back: HashSet<TaskIdx> = HashSet::new();
        // Behind a miss / a non-cacheable task that still runs in this wave
        let mut behind_miss: HashSet<TaskIdx> = HashSet::new();
        let mut behind_uncacheable: HashSet<TaskIdx> = HashSet::new();

        for level in batch.levels(&self.graph) {
            let mut run_now = vec![];
            let mut look_up = vec![];
            for t in level {
                let deps = batch.deps_of(&self.graph, t);
                if deps.iter().any(|d| held_back.contains(d)) {
                    held_back.insert(t);
                    continue;
                }
                let pending = |d: &TaskIdx, cacheable: bool| {
                    to_run_set.contains(d) && self.graph[*d].cache == cacheable
                };
                let after_miss = deps
                    .iter()
                    .any(|d| behind_miss.contains(d) || pending(d, true));
                let after_uncacheable = deps
                    .iter()
                    .any(|d| behind_uncacheable.contains(d) || pending(d, false));
                if after_miss {
                    behind_miss.insert(t);
                }
                if after_uncacheable {
                    behind_uncacheable.insert(t);
                }

                let deferred = self
                    .config
                    .hashing_deferred_task_ids
                    .contains(self.graph.id(t));
                if deferred && after_miss {
                    run_now.push(t);
                    if to_run_set.insert(t) {
                        to_run.push(t);
                    }
                    rehash_after_run.insert(t);
                } else if deferred && after_uncacheable {
                    held_back.insert(t);
                } else {
                    look_up.push(t);
                }
            }

            let to_hash: Vec<TaskIdx> = run_now.iter().chain(&look_up).copied().collect();
            if !to_hash.is_empty() {
                self.hash_tasks(&to_hash, false).await?;
            }

            if look_up.is_empty() {
                continue;
            }
            let hits = self.apply_cached_results(&look_up).await?;
            let cached: HashSet<String> = hits.iter().map(|r| r.task_id.clone()).collect();
            if !hits.is_empty() {
                let cached_tasks: Vec<TaskIdx> = hits
                    .iter()
                    .filter_map(|r| self.graph.idx(&r.task_id))
                    .collect();
                self.schedule_tasks(&cached_tasks).await?;
                self.pre_run_steps(&cached_tasks, group_id).await?;
                // Replayed from the cache, so not written back
                self.post_run_steps(&hits, false, group_id).await?;
            }
            cached_results.extend(hits);
            for t in look_up {
                if !cached.contains(self.graph.id(t)) && to_run_set.insert(t) {
                    to_run.push(t);
                }
            }
        }

        Ok(CachedWave {
            cached_results,
            tasks_to_run: to_run,
            rehash_after_run,
        })
    }

    /// `runBatch`: forks the batch's worker and renders what it reports
    pub(in crate::native::tasks::orchestrator) async fn run_batch_worker(
        self: &Rc<Self>,
        batch: &BatchGraph,
    ) -> anyhow::Result<Vec<TaskResult>> {
        // Cleanup may have run meanwhile, and would never kill a worker forked now
        if self.stop_requested() {
            return self.stopped_batch_results(batch).await;
        }
        let fork = self.batch_fork(batch).await?;
        if self.stop_requested() {
            return self.stopped_batch_results(batch).await;
        }
        self.log_batch_start(batch);
        let end = self.fork_batch_worker(batch, fork).await;
        self.finish_batch(batch, end).await
    }

    pub(in crate::native::tasks::orchestrator) async fn fork_batch_worker(
        self: &Rc<Self>,
        batch: &BatchGraph,
        fork: BatchFork,
    ) -> BatchEnd {
        let this = Rc::clone(self);
        let on_task_result = move |message: String| {
            let this = Rc::clone(&this);
            async move { this.apply_batch_task_result(&message).await }.boxed_local()
        };
        self.launcher.run_batch(batch, fork, on_task_result).await
    }

    /// `forkProcessForBatch`'s fork, and the capture `BatchProcess` writes
    /// where the output is not printed as it comes
    async fn batch_fork(self: &Rc<Self>, batch: &BatchGraph) -> anyhow::Result<BatchFork> {
        let Some(worker) = &self.config.batch_worker else {
            anyhow::bail!("Nx did not ready {} to run as a batch", batch.id);
        };
        let (full_task_graph, run_task_graph, project_graph) = futures::try_join!(
            self.launcher.fork_json(ForkJson::FullTaskGraph),
            self.launcher.fork_json(ForkJson::TaskGraph),
            self.launcher.fork_json(ForkJson::ProjectGraph)
        )
        .map_err(|e| anyhow::anyhow!(e))?;
        let task_graph = batch
            .task_graph_json(&self.graph, &run_task_graph)
            .map_err(|e| anyhow::anyhow!(e))?;
        let message = format!(
            r#"{{"type":0,"executorName":{},"projectGraph":{project_graph},"batchTaskGraph":{task_graph},"fullTaskGraph":{full_task_graph}}}"#,
            serde_json::to_string(&batch.executor_name)?,
        );
        let mut env = worker.env.clone();
        env.insert("NX_FORKED_TASK_EXECUTOR".into(), "true".into());
        Ok(BatchFork {
            argv: worker.argv.clone(),
            cwd: self.config.fork_cwd.clone(),
            env,
            message,
            capture_path: self
                .captures_batch_output()
                .then(|| self.cache.batch_output_path(&batch_capture_key(&batch.id))),
        })
    }

    /// `logBatchStart`
    fn log_batch_start(&self, batch: &BatchGraph) {
        let command = match batch.tasks[..] {
            [t] => self.printed_command(t),
            _ => String::new(),
        };
        self.calls().0.terminal(Entry::BatchStart {
            executor: &batch.executor_name,
            count: batch.tasks.len(),
            command: &command,
        });
    }

    /// What a killed worker reports
    async fn stopped_batch_results(&self, batch: &BatchGraph) -> anyhow::Result<Vec<TaskResult>> {
        let mut stopped = vec![];
        for &t in &batch.tasks {
            self.stamp_stopped_at(t);
            stopped.push(TaskResult {
                task_id: self.id(t),
                status: TaskStatus::Stopped,
                code: 1,
                terminal_output: Some(String::new()),
            });
        }
        Ok(stopped)
    }

    async fn apply_cached_results(&self, tasks: &[TaskIdx]) -> anyhow::Result<Vec<TaskResult>> {
        let cacheable: Vec<TaskIdx> = tasks
            .iter()
            .copied()
            .filter(|&t| self.graph[t].cache)
            .collect();
        if cacheable.is_empty() {
            return Ok(vec![]);
        }
        let hits = self.fetch_cache_hits(&cacheable).await?;
        if hits.is_empty() {
            return Ok(vec![]);
        }
        let results = self.finalize_cache_hits(hits, None).await?;
        // Before their lifecycle starts, as TaskOrchestrator prints them
        self.calls().print_task_terminal_outputs(&results).await?;
        Ok(results)
    }
}
