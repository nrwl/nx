//! Each task's pre- and post-run steps and its completion, as
//! `TaskOrchestrator`'s `preRunSteps`, `postRunSteps` and `complete`

use super::*;

impl Orchestrator {
    /// Stamps each task's start and tells the life cycles, as `preRunSteps` does
    pub(in crate::native::tasks::orchestrator) async fn pre_run_steps(
        &self,
        tasks: &[TaskIdx],
        group_id: usize,
    ) -> anyhow::Result<()> {
        let now = now_ms();
        self.runs.stamp_start(tasks, now);
        let started: Vec<&Task> = tasks.iter().map(|&t| &self.graph[t]).collect();
        self.life_cycles.start_tasks(&started, group_id, now).await
    }

    /// Tells the life cycles `end` ended. `outputs`: where each one's terminal
    /// output is, as JS's `endTasks` gets it
    async fn end_tasks(
        &self,
        end: &[TaskResult],
        outputs: &[TaskResult],
        shown: &[Printed<'_>],
        group_id: usize,
        js: JsEnd<'_>,
    ) -> anyhow::Result<()> {
        let outputs: HashMap<&str, &str> = outputs
            .iter()
            .filter_map(|r| Some((r.task_id.as_str(), r.terminal_output.as_deref()?)))
            .collect();
        let hashes: Vec<(TaskIdx, Option<String>)> = end
            .iter()
            .map(|r| {
                let t = self.graph.idx(&r.task_id).expect("result of a graph task");
                (t, self.hash(t))
            })
            .collect();
        let ended: Vec<EndedTask> = end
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
        self.life_cycles
            .end_tasks(&TasksEnded {
                ended: &ended,
                shown,
                group_id,
                now: now_ms(),
                js,
            })
            .await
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
                && !self.cache_state.unrestored(t)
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
        let cached = match cached {
            Ok(cached) => cached,
            // As `handleDiscreteWorkerFailure`, without storing the failure
            Err(e) => {
                let message = format!("{e:#}");
                let mut failed = results.to_vec();
                for r in &mut failed {
                    if !to_cache.iter().any(|c| c.task_id == r.task_id) {
                        continue;
                    }
                    let t = self.graph.idx(&r.task_id).expect("result of a graph task");
                    self.cache_state.forget_persisted(t);
                    self.life_cycles
                        .print_output(&r.task_id, TaskStatus::Failure, &message)
                        .await?;
                    r.status = TaskStatus::Failure;
                    r.code = 1;
                    r.terminal_output = Some(message.clone());
                }
                return Box::pin(
                    self.post_run_steps_after(&failed, None, false, replayed, group_id),
                )
                .await;
            }
        };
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
                // A task that failed before it was hashed has nothing to record
                if recorded(r)
                    && let Some(hash) = self.hash(t)
                {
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
        let shown: Vec<Printed> = print
            .iter()
            .map(|p| {
                let result = results.iter().find(|r| r.task_id == p.task_id);
                let output = result.and_then(|r| r.terminal_output.as_deref());
                Printed {
                    task_id: p.task_id,
                    status: p.status,
                    terminal_output: output.unwrap_or_default(),
                }
            })
            .collect();
        let steps = PostRun {
            results,
            print: &print,
            ended_at,
            end: &end,
            times: &times,
            group_id,
        };
        let posted = self
            .end_tasks(&end, results, &shown, group_id, JsEnd::PostRun(steps))
            .await;
        // Once JS has ended the tasks, as `endTasks` showed them
        self.life_cycles.set_task_statuses(&statuses).await;
        // The tasks complete even when JS failed the run, so nothing waits on them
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
        self.life_cycles
            .print_output(task_id, planned_status(code), output)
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
                    let js = JsEnd::EndTasks {
                        results: &to_report,
                        times: &times,
                    };
                    self.end_tasks(&to_report, &to_report, &[], group_id, js)
                        .await?;
                }
                self.life_cycles.set_task_statuses(&statuses).await;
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
                self.loop_detector.release(t);
                if result.status.is_failure_like() {
                    if self.config.bail {
                        // Only the tasks already running finish
                        self.bailed.set(true);
                        self.readiness.abort_all();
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

    /// Stamps the end of a task Rust stopped, which JS hears with `endTasks`
    pub(super) fn stamp_stopped_at(&self, task: TaskIdx) {
        self.runs.stamp_stopped(task, now_ms());
    }

    /// `getPrintableCommandArgsForTask(task).join(' ')`, without the overrides
    /// where JS could not read them
    pub(super) fn printed_command(&self, task: TaskIdx) -> String {
        let t = &self.graph[task];
        let json = self.statics[task].fork_message.as_deref();
        json.and_then(|json| printable_command(t, json))
            .unwrap_or_else(|| format!("run {}:{}", t.target.project, t.target.target))
    }

    /// A batch worker's times for a task, which JS's `Task` gets at `endTasks`
    pub(super) fn set_times(&self, task: TaskIdx, start: Option<f64>, end: Option<f64>) {
        self.runs.set_reported(task, start, end);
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
