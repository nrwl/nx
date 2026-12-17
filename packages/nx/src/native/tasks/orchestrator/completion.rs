//! Each task's start and end: life cycle hooks, post-run steps, completion and groups

use super::*;

impl Orchestrator {
    pub(in crate::native::tasks::orchestrator) async fn pre_run_steps(
        &self,
        tasks: &[TaskIdx],
        group_id: usize,
    ) -> anyhow::Result<()> {
        let now = self.start_life_cycle_tasks(tasks, group_id).await;
        self.calls()
            .start_tasks(&self.ids(tasks), group_id, now)
            .await
    }

    /// Stamps each task's start, as the host's `startTasks` does, and tells
    /// the TUI and the Rust life cycles; returns the stamp
    pub(super) async fn start_life_cycle_tasks(&self, tasks: &[TaskIdx], group_id: usize) -> f64 {
        let now = now_ms();
        self.runs.stamp_start(tasks, now);
        let calls = self.calls();
        if calls.has_tui() {
            let started = tasks.iter().map(|&t| Task {
                start_time: Some(now as i64),
                ..self.graph[t].clone()
            });
            calls
                .tell_tui(Display::TasksStarted(started.collect()))
                .await;
        }
        if let Some(life_cycles) = &self.config.life_cycles {
            let started: Vec<&Task> = tasks.iter().map(|&t| &self.graph[t]).collect();
            life_cycles.start_tasks(&started, group_id, now);
        }
        now
    }

    /// The TUI's `endTasks`, before JS's: `outputs` holds each result's output
    async fn end_tui_tasks(&self, results: &[TaskResult], outputs: &[TaskResult]) {
        let calls = self.calls();
        if !calls.has_tui() || results.is_empty() {
            return;
        }
        let ended = results.iter().map(|r| {
            let t = self.graph.idx(&r.task_id).expect("result of a graph task");
            let (start_time, end_time) = self.runs.times(t);
            let output = outputs.iter().find(|o| o.task_id == r.task_id);
            LifeCycleTaskResult {
                task: Task {
                    start_time: start_time.map(|ms| ms as i64),
                    end_time: end_time.map(|ms| ms as i64),
                    ..self.graph[t].clone()
                },
                status: r.status.as_str().to_string(),
                code: r.code,
                terminal_output: output.and_then(|o| o.terminal_output.clone()),
            }
        });
        calls.tell_tui(Display::TasksEnded(ended.collect())).await;
    }

    /// `outputs`: where each result's terminal output is, as JS's `endTasks` gets it
    pub(super) fn end_life_cycle_tasks(
        &self,
        results: &[TaskResult],
        outputs: &[TaskResult],
        group_id: usize,
    ) {
        let Some(life_cycles) = &self.config.life_cycles else {
            return;
        };
        let outputs: HashMap<&str, &str> = outputs
            .iter()
            .filter_map(|r| Some((r.task_id.as_str(), r.terminal_output.as_deref()?)))
            .collect();
        let hashes: Vec<(TaskIdx, Option<String>)> = results
            .iter()
            .map(|r| {
                let t = self.graph.idx(&r.task_id).expect("result of a graph task");
                (t, self.hash(t))
            })
            .collect();
        let ended: Vec<EndedTask> = results
            .iter()
            .zip(&hashes)
            .map(|(r, (t, hash))| {
                let (start_time, end_time) = self.runs.times(*t);
                EndedTask {
                    task: &self.graph[*t],
                    status: r.status,
                    code: r.code,
                    hash: hash.as_deref(),
                    start_time,
                    end_time,
                    terminal_output: outputs.get(r.task_id.as_str()).copied(),
                }
            })
            .collect();
        life_cycles.end_tasks(&ended, group_id, now_ms());
    }

    pub(in crate::native::tasks::orchestrator) async fn post_run_steps(
        self: &Rc<Self>,
        results: &[TaskResult],
        should_cache: bool,
        group_id: usize,
    ) -> anyhow::Result<()> {
        self.post_run_steps_after(results, None, should_cache, false, group_id)
            .await
    }

    /// `exited`: a planned task whose output the host prints first.
    /// `replayed`: the results are cache hits, whose output it prints first.
    pub(super) async fn post_run_steps_after(
        self: &Rc<Self>,
        results: &[TaskResult],
        exited: Option<&str>,
        should_cache: bool,
        replayed: bool,
        group_id: usize,
    ) -> anyhow::Result<()> {
        let ended_at = now_ms();
        // A streamed task's output is already on screen
        let exited = exited.filter(|id| {
            self.graph
                .idx(id)
                .is_some_and(|t| !self.statics[t].stream_output)
        });
        for r in results {
            let t = self.graph.idx(&r.task_id).expect("result of a graph task");
            self.runs.stamp_end(t, ended_at);
        }
        let stop = self.stop_requested();
        let to_cache = if should_cache && !stop {
            self.results_to_cache(results)
        } else {
            vec![]
        };
        // What the daemon records: not outputs it already matched
        let recorded = |r: &TaskResult| {
            let t = self.graph.idx(&r.task_id).expect("result of a graph task");
            self.daemon.is_some()
                && !stop
                && !self.graph[t].outputs.is_empty()
                && r.status != TaskStatus::LocalCacheKeptExisting
        };
        // Printed as the task exits, as TaskOrchestrator does, not after its
        // cache write or the daemon's record
        let print_first = exited.filter(|_| !to_cache.is_empty() || results.iter().any(recorded));
        let print = async {
            let Some(id) = print_first else {
                return Ok(());
            };
            let result = results.iter().find(|r| r.task_id == id);
            let result = result.expect("the exited task's result");
            let output = result.terminal_output.as_deref().unwrap_or_default();
            self.print_planned_output(&result.task_id, result.code, output)
                .await
        };
        let (printed, cached) = futures::join!(print, self.cache_results(&to_cache));
        printed?;
        let cached = cached.unwrap_or_else(|e| {
            warn_not_stored(results, e);
            vec![]
        });
        let exited = exited.filter(|_| print_first.is_none());
        let mut print: Vec<PrintedTask> = vec![];
        if replayed {
            print.extend(results.iter().map(|r| PrintedTask {
                task_id: &r.task_id,
                status: r.status,
            }));
        }
        if let Some(r) = exited.and_then(|id| results.iter().find(|r| r.task_id == id)) {
            print.push(PrintedTask {
                task_id: &r.task_id,
                status: planned_status(r.code),
            });
        }

        let record: Vec<TaskOutputs> = {
            let mut record = vec![];
            for r in results {
                let t = self.graph.idx(&r.task_id).expect("result of a graph task");
                let files = self.cache_state.take_output_files(t);
                if recorded(r) {
                    let Some(hash) = self.hashes.get(t) else {
                        anyhow::bail!("Task {} has not been hashed", r.task_id);
                    };
                    record.push(TaskOutputs {
                        outputs: self.graph[t].outputs.clone(),
                        hash,
                        files,
                    });
                }
            }
            record
        };
        let mut end = self.results_to_report(results.iter());
        // `results` already carries the output
        for r in &mut end {
            r.terminal_output = None;
        }
        let ending: Vec<TaskIdx> = end
            .iter()
            .map(|r| self.graph.idx(&r.task_id).expect("result of a graph task"))
            .collect();
        self.runs.start_ending(&ending);
        let with_display: Vec<_> = results.iter().map(|r| (r.clone(), None)).collect();
        let statuses = self.status_updates(&with_display);
        let times = self.take_reported_times(&end);
        // Each failure here warns: the tasks still complete
        if let Err(e) = self.persist_terminal_outputs(results, &cached).await {
            warn_not_stored(results, e);
        }
        if let Err(e) = self.finish_puts(&cached).await {
            warn_not_stored(results, e);
        }
        // Recorded before `endTasks`, as `postRunSteps` does
        if let Some(daemon) = self.daemon.as_ref().filter(|_| !record.is_empty())
            && let Err(e) = daemon.record_outputs(record).await
        {
            warn_not_stored(results, e);
        }
        // In the order `postRunSteps` calls JS's hooks
        let shown = print.iter().map(|p| {
            let result = results.iter().find(|r| r.task_id == p.task_id);
            let output = result.and_then(|r| r.terminal_output.as_deref());
            (p.task_id, output.unwrap_or_default())
        });
        if !print.is_empty() {
            self.calls()
                .tell_tui(Display::Outputs(shown.collect()))
                .await;
        }
        self.end_tui_tasks(&end, results).await;
        let posted = self
            .calls()
            .post_run_steps(&PostRun {
                results,
                print: &print,
                ended_at,
                end: &end,
                statuses: &statuses,
                times: &times,
                group_id,
            })
            .await;
        // The tasks complete even when JS failed the run, so nothing waits on them
        self.end_life_cycle_tasks(&end, results, group_id);
        let completed = self.complete_tasks(with_display, group_id, true).await;
        self.runs.finish_ending(&ending);
        if let Err(e) = &posted {
            self.fail_run(e);
        }
        posted?;
        completed?;
        self.clean_up_unneeded_continuous_tasks();
        self.schedule_next_tasks_and_release_threads().await
    }

    /// `finishPut`, but its JS upload: each outputs notice, then the warnings
    /// for outputs below a link
    async fn finish_puts(&self, cached: &[CachedTask]) -> anyhow::Result<()> {
        let notices = cached.iter().map(|c| {
            self.host.task_outputs(TaskOutputsUpdate {
                task_id: c.task_id.clone(),
                outputs: c.expanded_outputs.clone(),
            })
        });
        join_all(notices)
            .await
            .into_iter()
            .collect::<anyhow::Result<Vec<()>>>()?;
        for c in cached {
            if !c.outputs_below_a_link.is_empty() {
                let outputs: Vec<String> = c
                    .outputs_below_a_link
                    .iter()
                    .map(|o| format!("- {o}"))
                    .collect();
                tracing::warn!(
                    "Not caching {}\n\nThese outputs are inside a symlinked directory, so they cannot be cached:\n{}",
                    c.task_id,
                    outputs.join("\n")
                );
            }
        }
        Ok(())
    }

    /// Leaves each run task's output at its terminal output path, written
    /// once, and records its size
    async fn persist_terminal_outputs(
        &self,
        results: &[TaskResult],
        cached: &[CachedTask],
    ) -> anyhow::Result<()> {
        let mut writes = vec![];
        let mut records = vec![];
        let cached: HashSet<&str> = cached.iter().map(|c| c.task_id.as_str()).collect();
        {
            for r in results {
                let t = self.graph.idx(&r.task_id).expect("result of a graph task");
                // A task that failed before it was hashed has no path to write to
                let (Some(output), Some(hash)) = (&r.terminal_output, self.hashes.get(t)) else {
                    continue;
                };
                if r.status == TaskStatus::Skipped
                    || r.status.is_cache_hit()
                    || cached.contains(r.task_id.as_str())
                {
                    continue;
                }
                if self.cache_state.persist(t) {
                    writes.push((hash.clone(), output.clone()));
                }
                records.push((hash, output.len() as u64));
            }
        }
        if records.is_empty() {
            return Ok(());
        }
        let cache = Arc::clone(&self.cache);
        blocking(move || {
            for (hash, output) in writes {
                cache.write_terminal_output(&hash, &output)?;
            }
            cache.record_terminal_outputs(records)
        })
        .await
    }

    pub(in crate::native::tasks::orchestrator) async fn schedule_next_tasks_and_release_threads(
        &self,
    ) -> anyhow::Result<()> {
        if !self.stop_requested() {
            self.schedule_next_tasks().await?;
        }
        self.release_threads();
        Ok(())
    }

    pub(super) fn record_completed(&self, idx: TaskIdx, status: TaskStatus) {
        self.runs.record(idx, status);
    }

    pub(in crate::native::tasks::orchestrator) async fn complete(
        self: &Rc<Self>,
        results: &[TaskResult],
        group_id: usize,
    ) -> anyhow::Result<()> {
        let with_display: Vec<(TaskResult, Option<TuiTaskStatus>)> =
            results.iter().map(|r| (r.clone(), None)).collect();
        self.complete_with_display(with_display, group_id).await
    }

    pub(in crate::native::tasks::orchestrator) async fn complete_with_display(
        self: &Rc<Self>,
        results: Vec<(TaskResult, Option<TuiTaskStatus>)>,
        group_id: usize,
    ) -> anyhow::Result<()> {
        self.complete_tasks(results, group_id, false).await?;
        self.clean_up_unneeded_continuous_tasks();
        Ok(())
    }

    fn take_reported_times(&self, results: &[TaskResult]) -> Vec<TaskTimes> {
        results
            .iter()
            .filter_map(|r| {
                let (start_time, end_time) =
                    self.runs.take_reported(self.graph.idx(&r.task_id)?)?;
                Some(TaskTimes {
                    task_id: r.task_id.clone(),
                    start_time,
                    end_time,
                })
            })
            .collect()
    }

    /// `printTaskTerminalOutput` for a planned task that did not stream, as
    /// `TaskOrchestrator` prints it once the task exits
    pub(in crate::native::tasks::orchestrator) async fn print_planned_output(
        &self,
        task_id: &str,
        code: i32,
        output: &str,
    ) -> anyhow::Result<()> {
        self.calls()
            .print_task_terminal_output(task_id, planned_status(code), output)
            .await
    }

    /// Results `endTasks` reports: not yet completed and not skipped
    pub(super) fn results_to_report<'a>(
        &self,
        results: impl Iterator<Item = &'a TaskResult>,
    ) -> Vec<TaskResult> {
        results
            .filter(|r| {
                let t = self.graph.idx(&r.task_id).expect("result of a graph task");
                !self.is_completed(t) && r.status != TaskStatus::Skipped
            })
            .map(|r| TaskResult {
                code: r.status.code(),
                ..r.clone()
            })
            .collect()
    }

    /// The TUI statuses `complete_tasks` sets: one per task not yet completed
    pub(super) fn status_updates(
        &self,
        results: &[(TaskResult, Option<TuiTaskStatus>)],
    ) -> Vec<StatusUpdate> {
        if !self.config.tui_enabled {
            return vec![];
        }
        let mut seen = HashSet::new();
        results
            .iter()
            .filter(|(r, _)| {
                let t = self.graph.idx(&r.task_id).expect("result of a graph task");
                !self.is_completed(t) && seen.insert(t)
            })
            .map(|(r, display)| StatusUpdate {
                task_id: r.task_id.clone(),
                status: r.status,
                display: *display,
            })
            .collect()
    }

    /// `reported`: the caller already ended these and set their statuses
    pub(super) async fn complete_tasks(
        self: &Rc<Self>,
        mut results: Vec<(TaskResult, Option<TuiTaskStatus>)>,
        group_id: usize,
        mut reported: bool,
    ) -> anyhow::Result<()> {
        loop {
            if !std::mem::take(&mut reported) {
                let statuses = self.status_updates(&results);
                let to_report = self.results_to_report(results.iter().map(|(r, _)| r));
                if !to_report.is_empty() {
                    let times = self.take_reported_times(&to_report);
                    self.end_tui_tasks(&to_report, &to_report).await;
                    self.calls()
                        .end_tasks(&to_report, &statuses, &times, group_id)
                        .await?;
                    self.end_life_cycle_tasks(&to_report, &to_report, group_id);
                } else if !statuses.is_empty() {
                    self.calls().set_task_statuses(&statuses).await?;
                }
            }

            let idxs: Vec<TaskIdx> = results
                .iter()
                .map(|(r, _)| self.graph.idx(&r.task_id).expect("result of a graph task"))
                .collect();
            self.schedule.borrow_mut().complete(&idxs);

            let mut skip: Vec<(TaskResult, Option<TuiTaskStatus>)> = vec![];
            for ((result, _), &t) in results.iter().zip(&idxs) {
                if self.is_completed(t) {
                    continue;
                }
                self.record_completed(t, result.status);
                self.release_task_invocation(t);
                if result.status.is_failure_like() {
                    if self.config.bail {
                        // Only the tasks already running finish
                        self.bailed.set(true);
                        self.abort_all_readiness();
                    } else {
                        for dependent in self.graph.dependents(t) {
                            // A running task's own exit sets its status
                            if self.runs.is_running(dependent)
                                || self.runs.is_ending(dependent)
                                || self.continuous.is_running(dependent)
                            {
                                continue;
                            }
                            skip.push((
                                TaskResult {
                                    task_id: self.id(dependent),
                                    status: TaskStatus::Skipped,
                                    code: 1,
                                    terminal_output: None,
                                },
                                None,
                            ));
                        }
                    }
                }
            }
            if skip.is_empty() {
                return Ok(());
            }
            results = skip;
        }
    }
}

fn warn_not_stored(results: &[TaskResult], e: anyhow::Error) {
    let ids: Vec<&str> = results.iter().map(|r| r.task_id.as_str()).collect();
    tracing::warn!("Could not store the results of {}\n\n{e:#}", ids.join(", "));
}

/// How the host prints a planned task's output
fn planned_status(code: i32) -> TaskStatus {
    match code {
        0 => TaskStatus::Success,
        _ => TaskStatus::Failure,
    }
}
