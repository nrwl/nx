//! What `runBatch` renders of a batch: each task as its worker reports it,
//! then the results, with the worker's captured log folded or announced.

use std::io::Read;

use super::super::host::{BatchEnd, BatchTaskReport, TaskResult, TaskStatus};
use super::Orchestrator;
use super::batch::BatchGraph;
use super::output_style::paint;
use crate::native::pseudo_terminal::utf8_carry::Utf8Carry;

#[cfg(windows)]
const EOL: &str = "\r\n";
#[cfg(not(windows))]
const EOL: &str = "\n";

/// `figures` 3, which falls back to ASCII on Windows
#[cfg(windows)]
const FIGURES: Figures = Figures {
    tick: "√",
    cross: "×",
    square_small_filled: "[█]",
};
#[cfg(not(windows))]
const FIGURES: Figures = Figures {
    tick: "✔",
    cross: "✖",
    square_small_filled: "◼",
};

struct Figures {
    tick: &'static str,
    cross: &'static str,
    square_small_filled: &'static str,
}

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

/// `getStatusIcon`
fn group_icon(status: TaskStatus) -> &'static str {
    match status {
        TaskStatus::Success => "✅",
        TaskStatus::Failure => "❌",
        TaskStatus::Stopped => "⏹️",
        TaskStatus::Skipped | TaskStatus::LocalCacheKeptExisting => "⏩",
        TaskStatus::LocalCache | TaskStatus::RemoteCache => "🔁",
    }
}

/// What `printBatchFold` writes around the worker's log
struct Fold<'a> {
    capture: Option<&'a str>,
    trailer: Option<&'a str>,
    redirect_lines: bool,
}

/// What a write left of `output`'s line tracking
#[derive(Default)]
struct Written {
    text: String,
    at_line_start: bool,
}

impl Written {
    fn push(&mut self, text: &str) {
        if !text.is_empty() {
            self.at_line_start = text.ends_with('\n');
            self.text.push_str(text);
        }
    }

    /// `ensureLineStart`
    fn ensure_line_start(&mut self) {
        if !self.at_line_start {
            self.push(EOL);
        }
    }
}

impl Orchestrator {
    /// Writes as `output.writeTaskOutputChunk` does
    async fn write_out(&self, written: &mut Written) -> anyhow::Result<()> {
        let text = std::mem::take(&mut written.text);
        if text.is_empty() {
            return Ok(());
        }
        self.calls().write_task_output(&text, false).await
    }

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

    /// Whether a batch's output reaches the terminal as it comes, so it needs
    /// no capture: `printsBatchOutput`, outside log grouping
    pub(super) fn captures_batch_output(&self) -> bool {
        self.config.group_batch_output
            || !(self.config.prints_task_output && !self.config.tui_enabled)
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
                    self.render_safely(batch, self.print_grouped(batch, &results, capture))
                        .await?;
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
        let calls = self.calls();
        let reports = calls.batch_results(message).await?;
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
        calls.set_task_times(&reports).await?;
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
                let fold = Fold {
                    capture,
                    trailer,
                    redirect_lines: true,
                };
                self.render_safely(batch, self.print_fold(batch, &results, fold))
                    .await?;
            }
        }
        Ok((results, announced))
    }

    /// `renderBatchOutputSafely`: rendering never changes the batch's results
    async fn render_safely(
        &self,
        batch: &BatchGraph,
        render: impl Future<Output = anyhow::Result<()>>,
    ) -> anyhow::Result<()> {
        if let Err(e) = render.await {
            self.calls()
                .warn(
                    &format!("Could not render output for batch {}", batch.id),
                    &[format!("{e:#}")],
                )
                .await?;
        }
        Ok(())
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
        if self.config.prints_task_output
            && (self.config.prints_full_task_output || owns_diagnostic)
            && capture.is_some()
        {
            let fold = Fold {
                capture,
                trailer: None,
                redirect_lines: false,
            };
            self.print_fold(batch, results, fold).await?;
        }
        for r in results.iter().filter(|r| r.status != TaskStatus::Skipped) {
            self.calls()
                .print_task_terminal_output(
                    &r.task_id,
                    r.status,
                    r.terminal_output.as_deref().unwrap_or_default(),
                )
                .await?;
        }
        Ok(())
    }

    /// `printBatchFold`
    async fn print_fold(
        &self,
        batch: &BatchGraph,
        results: &[TaskResult],
        fold: Fold<'_>,
    ) -> anyhow::Result<()> {
        let renders = {
            let mut st = self.st();
            let renders = st.batch_fold_renders.entry(batch.id.clone()).or_default();
            *renders += 1;
            *renders
        };
        let label = match renders {
            1 => format!("batch {}", batch.id),
            n => format!("batch {}:{n}", batch.id),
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
        self.log_batch_group(&label, &fold, worst).await?;
        if !fold.redirect_lines {
            return Ok(());
        }
        let colors = self.config.color_supported;
        let note = paint("dim", &format!("(output in \"{label}\" above)"), colors);
        let mut written = Written {
            at_line_start: true,
            ..Default::default()
        };
        for r in results.iter().filter(|r| r.status != TaskStatus::Skipped) {
            let icon = match r.status {
                TaskStatus::Stopped => paint("cyan", FIGURES.square_small_filled, colors),
                TaskStatus::Failure => paint("red", FIGURES.cross, colors),
                _ => paint("green", FIGURES.tick, colors),
            };
            let command = self.batch_task_command(&r.task_id);
            written.ensure_line_start();
            written.push(&format!(
                "{icon}  {} {command}  {note}{EOL}",
                paint("dim", "nx run", colors)
            ));
        }
        self.write_out(&mut written).await
    }

    /// `getPrintableCommandArgsForTask(task).join(' ')` without its `run `
    fn batch_task_command(&self, id: &str) -> String {
        let printable = self.graph.idx(id).and_then(|t| {
            let json = self.statics[t].fork_message.as_deref()?;
            super::printable_command(&self.graph.tasks[t], json)
        });
        match printable {
            Some(command) => command.strip_prefix("run ").unwrap_or(&command).to_string(),
            None => id.to_string(),
        }
    }

    /// `output.logBatchGroup`, under grouping
    async fn log_batch_group(
        &self,
        label: &str,
        fold: &Fold<'_>,
        worst: TaskStatus,
    ) -> anyhow::Result<()> {
        let colors = self.config.color_supported;
        let header = format!(
            "::group::{} {}{}",
            group_icon(worst),
            paint("dim", "> ", colors),
            paint("bold", label, colors)
        );
        let mut written = Written::default();
        written.push(EOL);
        written.push(&header);
        written.push(EOL);
        written.push(EOL);
        let body = self.write_fold_body(fold, &mut written).await;
        // An open group would fold the rest of the run's output into it
        written.ensure_line_start();
        written.push(&format!("::endgroup::{EOL}"));
        self.write_out(&mut written).await?;
        body
    }

    async fn write_fold_body(&self, fold: &Fold<'_>, written: &mut Written) -> anyhow::Result<()> {
        if let Some(path) = fold.capture {
            // A batch that left nothing behind still has its group
            if let Ok(mut file) = std::fs::File::open(path) {
                let mut carry = Utf8Carry::default();
                let mut buffer = vec![0; 64 * 1024];
                loop {
                    let read = file.read(&mut buffer)?;
                    if read == 0 {
                        break;
                    }
                    written.push(&carry.feed(&buffer[..read]));
                    self.write_out(written).await?;
                }
                written.push(&carry.flush());
            }
        }
        if let Some(trailer) = fold.trailer {
            written.ensure_line_start();
            written.push(&format!("{trailer}{EOL}"));
        }
        Ok(())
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
        if self.config.prints_task_output && !self.config.tui_enabled {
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
