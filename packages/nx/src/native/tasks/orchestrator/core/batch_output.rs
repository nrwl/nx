//! What `runBatch` renders of a batch: each task as its worker reports it,
//! then the results, with the worker's captured log folded or announced. Rust
//! decides what is shown; JS writes it, a batch at a time.

use super::super::host::{
    BatchEnd, BatchFold, BatchRedirect, BatchTaskReport, TaskResult, TaskStatus,
};
use super::Orchestrator;
use super::batch::BatchGraph;

/// `batchWorkerLogExplains`
fn worker_log_explains(status: TaskStatus) -> bool {
    match status {
        TaskStatus::Failure | TaskStatus::Stopped | TaskStatus::Skipped => true,
        TaskStatus::Success
        | TaskStatus::LocalCache
        | TaskStatus::LocalCacheKeptExisting
        | TaskStatus::RemoteCache => false,
    }
}

impl Orchestrator {
    /// `runBatch`'s `onTaskResults`, for a `CompleteTask` message
    pub(super) async fn apply_batch_task_result(&self, message: &str) -> anyhow::Result<()> {
        let calls = self.calls();
        let report = calls.batch_task_result(message).await?;
        let status = report.resolved_status();
        if let Some(t) = self.graph.idx(&report.task_id) {
            self.set_times(t, report.start_time, report.end_time);
        }
        // Under grouping, printed with the batch's results instead
        let print = status != TaskStatus::Skipped && !self.config.group_batch_output;
        calls.report_batch_task(&report, status, print).await
    }

    /// `printsBatchOutput`: a batch's output reaches the terminal as it comes
    fn prints_batch_output(&self) -> bool {
        self.config.prints_task_output && !self.config.tui_enabled
    }

    /// Whether a batch's output is captured: under log grouping, or where it
    /// is not printed as it comes
    pub(super) fn captures_batch_output(&self) -> bool {
        self.config.group_batch_output || !self.prints_batch_output()
    }

    /// `runBatch`'s end: the batch's results, rendered
    pub(super) async fn finish_batch(
        &self,
        batch: &BatchGraph,
        end: BatchEnd,
    ) -> anyhow::Result<Vec<TaskResult>> {
        let capture = end.captured_output_path.as_deref();
        let (results, announced) = match &end.message {
            Some(message) => {
                let results = self.reported_results(message).await?;
                if self.config.group_batch_output {
                    self.print_grouped(batch, &results, capture).await?;
                }
                let announced = self.announce_worker_log(batch, &results, capture).await?;
                (results, announced)
            }
            None => self.crashed_results(batch, &end, capture).await?,
        };
        if let Some(path) = capture
            && !announced
        {
            // A locked file stays: throwing here would replace the batch's results
            let _ = std::fs::remove_file(path);
        }
        Ok(results)
    }

    /// `runBatch`'s results, from a `CompleteBatchExecution` message
    async fn reported_results(&self, message: &str) -> anyhow::Result<Vec<TaskResult>> {
        let reports = self.calls().batch_results(message).await?;
        let mut results = Vec::with_capacity(reports.len());
        for report in &reports {
            let status = report.resolved_status();
            if let Some(t) = self.graph.idx(&report.task_id) {
                self.set_times(t, report.start_time, report.end_time);
            }
            results.push(TaskResult {
                task_id: report.task_id.clone(),
                status,
                code: if status == TaskStatus::Success { 0 } else { 1 },
                terminal_output: report.terminal_output.clone(),
            });
        }
        Ok(results)
    }

    /// `runBatch`'s catch: the worker ended without reporting its results
    async fn crashed_results(
        &self,
        batch: &BatchGraph,
        end: &BatchEnd,
        capture: Option<&str>,
    ) -> anyhow::Result<(Vec<TaskResult>, bool)> {
        let stopping = self.stop_requested();
        let error = end.error.as_deref().unwrap_or_default();
        let mut results = Vec::with_capacity(batch.tasks.len());
        for &t in &batch.tasks {
            if stopping {
                let ended_at = self.stamp_end_time(t);
                self.calls()
                    .set_end_time(self.graph.id(t), ended_at)
                    .await?;
            }
            results.push(TaskResult {
                task_id: self.id(t),
                status: if stopping {
                    TaskStatus::Stopped
                } else {
                    TaskStatus::Failure
                },
                code: 1,
                terminal_output: Some(if stopping { "" } else { error }.to_string()),
            });
        }
        let announced = self.announce_worker_log(batch, &results, capture).await?;
        // Nothing went to a task, so the log is the only record. A stop's
        // exit-code error only restates the cancellation.
        if self.config.group_batch_output && self.config.prints_task_output {
            let trailer = Some(error).filter(|e| !stopping && !e.is_empty());
            if capture.is_some() || trailer.is_some() {
                let fold = self.fold(batch, &results, capture, trailer, true);
                self.calls()
                    .render_batch(&batch.id, Some(&fold), &[])
                    .await?;
            }
        }
        Ok((results, announced))
    }

    /// `printGroupedBatchOutput`: the worker's log as a fold when it may
    /// explain something, then each task through the life cycle
    async fn print_grouped(
        &self,
        batch: &BatchGraph,
        results: &[TaskResult],
        capture: Option<&str>,
    ) -> anyhow::Result<()> {
        let owns_diagnostic = results.iter().any(|r| worker_log_explains(r.status));
        let fold = (self.config.prints_task_output
            && (self.config.prints_full_task_output || owns_diagnostic)
            && capture.is_some())
        .then(|| self.fold(batch, results, capture, None, false));
        let prints: Vec<&TaskResult> = results
            .iter()
            .filter(|r| r.status != TaskStatus::Skipped)
            .collect();
        if fold.is_none() && prints.is_empty() {
            return Ok(());
        }
        self.calls()
            .render_batch(&batch.id, fold.as_ref(), &prints)
            .await
    }

    /// `printBatchFold`'s label, icon and redirect lines
    fn fold<'a>(
        &self,
        batch: &BatchGraph,
        results: &'a [TaskResult],
        capture: Option<&'a str>,
        trailer: Option<&'a str>,
        redirect_lines: bool,
    ) -> BatchFold<'a> {
        let renders = {
            let mut st = self.st();
            let renders = st.batch_fold_renders.entry(batch.id.clone()).or_default();
            *renders += 1;
            *renders
        };
        let any = |status| results.iter().any(|r| r.status == status);
        let worst = [
            TaskStatus::Failure,
            TaskStatus::Stopped,
            TaskStatus::Skipped,
        ]
        .into_iter()
        .find(|&s| any(s))
        .unwrap_or(TaskStatus::Success);
        let redirects = results
            .iter()
            .filter(|r| redirect_lines && r.status != TaskStatus::Skipped)
            .map(|r| BatchRedirect {
                task_id: &r.task_id,
                status: r.status,
            })
            .collect();
        BatchFold {
            label: match renders {
                1 => format!("batch {}", batch.id),
                n => format!("batch {}:{n}", batch.id),
            },
            worst,
            captured_output_path: capture,
            trailer,
            redirects,
        }
    }

    /// `announceBatchWorkerLog`: hands the life cycle the worker's log when
    /// something failed and it was not printed as it came
    async fn announce_worker_log(
        &self,
        batch: &BatchGraph,
        results: &[TaskResult],
        capture: Option<&str>,
    ) -> anyhow::Result<bool> {
        let Some(path) = capture else {
            return Ok(false);
        };
        if self.prints_batch_output() {
            return Ok(false);
        }
        if !results.iter().any(|r| worker_log_explains(r.status)) {
            return Ok(false);
        }
        // A capture that failed on its first write exists and is empty
        if std::fs::metadata(path).map_or(true, |m| m.len() == 0) {
            return Ok(false);
        }
        self.calls().batch_output_available(&batch.id, path).await?;
        Ok(true)
    }
}

impl BatchTaskReport {
    /// `resolveBatchTaskStatus`. Batch executors report statuses untyped: one
    /// Nx does not know fails the task.
    pub fn resolved_status(&self) -> TaskStatus {
        match &self.status {
            Some(status) => serde_json::from_value(serde_json::Value::String(status.clone()))
                .unwrap_or(TaskStatus::Failure),
            None if self.success => TaskStatus::Success,
            None => TaskStatus::Failure,
        }
    }
}
