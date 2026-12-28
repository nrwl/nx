//! Port of `applyFromCacheOrRunBatch` and its waves. `batch_worker` runs the
//! worker, and `batch_output` renders what it reports.

use super::life_cycle::Printed;
use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::rc::Rc;

use futures::FutureExt;
use futures::future::LocalBoxFuture;

use super::host::{TaskResult, TaskStatus};
use super::output::Entry;
use super::{Orchestrator, SharedUnit};
use crate::native::tasks::batch_graph::BatchGraph;
use crate::native::tasks::graph::TaskIdx;

pub(super) mod output;
use crate::native::tui::lifecycle::{BatchInfo, BatchStatus};

#[derive(Default)]
struct BatchState {
    /// `batchOutputAvailable`'s calls, made once the run ends
    logs: Vec<(String, String)>,
    /// Resolves once the batch the coordinator is running has reported
    running: Option<SharedUnit>,
    /// Folds rendered for each batch id, which labels a re-run's fold
    fold_renders: HashMap<String, usize>,
}

#[derive(Default)]
pub(super) struct Batches(RefCell<BatchState>);

impl Batches {
    pub(super) fn set_running(&self, running: Option<SharedUnit>) {
        self.0.borrow_mut().running = running;
    }

    pub(super) fn running(&self) -> Option<SharedUnit> {
        self.0.borrow().running.clone()
    }

    pub(super) fn add_log(&self, batch_id: String, path: String) {
        self.0.borrow_mut().logs.push((batch_id, path));
    }

    pub(super) fn take_logs(&self) -> Vec<(String, String)> {
        std::mem::take(&mut self.0.borrow_mut().logs)
    }

    /// How many folds `batch_id` has rendered, counting this one
    pub(super) fn next_fold_render(&self, batch_id: &str) -> usize {
        let mut st = self.0.borrow_mut();
        let renders = st.fold_renders.entry(batch_id.to_string()).or_default();
        *renders += 1;
        *renders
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
        if self.bailed.get() || self.stop_requested() {
            return Ok(vec![]);
        }
        let task_ids = self.ids(&batch.tasks);
        self.life_cycles.register_running_batch(&task_ids);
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
        while !wave.tasks.is_empty() && !self.bailed.get() && !self.stop_requested() {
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
                && self.runs.status(t) == Some(TaskStatus::Skipped)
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
                self.runs.status(*t),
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
            let failed = match to_rehash.is_empty() {
                true => HashMap::new(),
                false => self.processor.hash_failures(&to_rehash, true).await,
            };
            // Ran, but with no hash to cache it under
            for result in &mut batch_results {
                let Some(e) = self.graph.idx(&result.task_id).and_then(|t| failed.get(&t)) else {
                    continue;
                };
                let mut output = result.terminal_output.take().unwrap_or_default();
                if !output.is_empty() && !output.ends_with('\n') {
                    output.push('\n');
                }
                result.terminal_output = Some(output + e);
                result.status = TaskStatus::Failure;
                result.code = 1;
            }
            let (unhashed, hashed): (Vec<TaskResult>, Vec<TaskResult>) =
                std::mem::take(&mut batch_results)
                    .into_iter()
                    .partition(|r| {
                        self.graph
                            .idx(&r.task_id)
                            .is_some_and(|t| failed.contains_key(&t))
                    });
            if !unhashed.is_empty() {
                self.post_run_steps(&unhashed, false, group_id).await?;
            }
            batch_results = hashed;
            if !batch_results.is_empty() {
                self.post_run_steps(&batch_results, do_not_skip_cache, group_id)
                    .await?;
            }
            batch_results.extend(unhashed);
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
            let failed = self
                .hash_or_fail_each(&batch.tasks, do_not_skip_cache, group_id)
                .await?;
            return Ok(CachedWave {
                cached_results: failed,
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
                // Failed to hash earlier in this wave, or skipped by one that did
                if self.is_completed(t) {
                    continue;
                }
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
                let failed = self
                    .hash_or_fail_each(&to_hash, do_not_skip_cache, group_id)
                    .await?;
                if !failed.is_empty() {
                    look_up.retain(|&t| !self.is_completed(t));
                    cached_results.extend(failed);
                }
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
        let ready = || {
            if self.stop_requested() {
                return false;
            }
            self.log_batch_start(batch);
            true
        };
        let end = self
            .launcher
            .run_batch(
                batch,
                self.captures_batch_output(),
                ready,
                self.batch_task_result(),
            )
            .await?;
        match end {
            Some(end) => self.finish_batch(batch, end).await,
            None => self.stopped_batch_results(batch).await,
        }
    }

    #[cfg(test)]
    pub(in crate::native::tasks::orchestrator) async fn fork_batch_worker(
        self: &Rc<Self>,
        batch: &BatchGraph,
        fork: super::host::BatchFork,
    ) -> super::host::BatchEnd {
        self.launcher
            .fork_batch(batch, fork, self.batch_task_result())
            .await
    }

    fn batch_task_result(
        self: &Rc<Self>,
    ) -> impl Fn(String) -> LocalBoxFuture<'static, anyhow::Result<()>> + 'static {
        let this = Rc::clone(self);
        move |message: String| {
            let this = Rc::clone(&this);
            async move { this.apply_batch_task_result(&message).await }.boxed_local()
        }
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
        let printed: Vec<Printed> = results
            .iter()
            .map(|r| Printed {
                task_id: &r.task_id,
                status: r.status,
                terminal_output: r.terminal_output.as_deref().unwrap_or_default(),
            })
            .collect();
        self.life_cycles.print_outputs(&printed).await?;
        Ok(results)
    }
}
