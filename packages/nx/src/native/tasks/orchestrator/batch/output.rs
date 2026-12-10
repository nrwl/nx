//! What `runBatch` renders of a batch: each task as its worker reports it,
//! then the results, with the worker's captured log folded or announced.

use std::borrow::Cow;

use serde::Deserialize;

use super::super::core::Orchestrator;
use super::super::host::{BatchEnd, BatchFold, BatchTaskReport, TaskResult, TaskStatus};
use super::super::output::Entry;
use super::BatchGraph;
use crate::native::terminal::OpenFile;

/// A `CompleteTask` message
#[derive(Deserialize)]
struct CompleteTask {
    task: String,
    result: WorkerResult,
}

/// A `CompleteBatchExecution` message, its results in the worker's order
#[derive(Deserialize)]
struct CompleteBatch {
    results: Ordered,
}

/// What the worker reports of a task, as `batchTaskReport` reads it
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkerResult {
    #[serde(default)]
    success: serde_json::Value,
    #[serde(default)]
    status: Option<String>,
    #[serde(default)]
    terminal_output: Option<String>,
    #[serde(default)]
    start_time: Option<f64>,
    #[serde(default)]
    end_time: Option<f64>,
}

impl WorkerResult {
    fn report(self, task_id: String) -> BatchTaskReport {
        use serde_json::Value;
        // `!!result.success`
        let success = match &self.success {
            Value::Null => false,
            Value::Bool(b) => *b,
            Value::Number(n) => n.as_f64().is_some_and(|n| n != 0.0),
            Value::String(s) => !s.is_empty(),
            Value::Array(_) | Value::Object(_) => true,
        };
        BatchTaskReport {
            task_id,
            success,
            status: self.status,
            terminal_output: self.terminal_output,
            start_time: self.start_time,
            end_time: self.end_time,
        }
    }
}

struct Ordered(Vec<(String, WorkerResult)>);

impl<'de> Deserialize<'de> for Ordered {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct Visit;
        impl<'de> serde::de::Visitor<'de> for Visit {
            type Value = Ordered;
            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
                f.write_str("results by task id")
            }
            fn visit_map<A: serde::de::MapAccess<'de>>(
                self,
                mut map: A,
            ) -> Result<Ordered, A::Error> {
                let mut entries = vec![];
                while let Some(entry) = map.next_entry()? {
                    entries.push(entry);
                }
                Ok(Ordered(entries))
            }
        }
        d.deserialize_map(Visit)
    }
}

/// A worker's message parsed as `JSON.parse` does, but for lone surrogates,
/// which become U+FFFD as they do when a JS string reaches Rust
fn parse<T: serde::de::DeserializeOwned>(message: &str) -> anyhow::Result<T> {
    Ok(serde_json::from_str(&without_lone_surrogates(message))?)
}

/// `message` with each `\u` escape of half a surrogate pair as `\ufffd`
fn without_lone_surrogates(message: &str) -> Cow<'_, str> {
    if !message.contains("\\u") {
        return Cow::Borrowed(message);
    }
    let escape = |at: usize| -> Option<u32> {
        let hex = message.get(at..at + 6)?.strip_prefix("\\u")?;
        u32::from_str_radix(hex, 16).ok()
    };
    let bytes = message.as_bytes();
    let mut out = String::with_capacity(message.len());
    let (mut i, mut copied) = (0, 0);
    while i < bytes.len() {
        if bytes[i] != b'\\' {
            i += 1;
            continue;
        }
        let Some(unit) = escape(i) else {
            // Any other escape: skip what it escapes
            i += 2;
            continue;
        };
        let high = (0xd800..0xdc00).contains(&unit);
        let paired = high && escape(i + 6).is_some_and(|u| (0xdc00..0xe000).contains(&u));
        if paired {
            i += 12;
        } else if (0xd800..0xe000).contains(&unit) {
            out.push_str(&message[copied..i]);
            out.push_str("\\ufffd");
            i += 6;
            copied = i;
        } else {
            i += 6;
        }
    }
    if copied == 0 {
        return Cow::Borrowed(message);
    }
    out.push_str(&message[copied..]);
    Cow::Owned(out)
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

impl Orchestrator {
    /// `runBatch`'s `onTaskResults`, for a `CompleteTask` message
    pub(in crate::native::tasks::orchestrator) async fn apply_batch_task_result(
        &self,
        message: &str,
    ) -> anyhow::Result<()> {
        let CompleteTask { task, result } = parse(message)?;
        let report = result.report(task);
        let status = report.resolved_status();
        if let Some(t) = self.graph.idx(&report.task_id) {
            self.set_times(t, report.start_time, report.end_time);
        }
        // Under grouping, printed with the batch's results instead
        let print = status != TaskStatus::Skipped && !self.config.group_batch_output;
        self.report_batch_task(&report, status, print).await
    }

    /// The life cycle hears of a reported task, with its output printed
    /// when `print` is set
    async fn report_batch_task(
        &self,
        report: &BatchTaskReport,
        status: TaskStatus,
        print: bool,
    ) -> anyhow::Result<()> {
        let id = &report.task_id;
        let output = report.terminal_output.as_deref().unwrap_or_default();
        // Appended first, so the life cycle's print finds the pane filled
        if let Some(tui) = &self.config.tui
            && !output.is_empty()
        {
            tui.append_task_output(id.clone(), output.to_string(), false);
        }
        if print {
            self.calls()
                .print_task_terminal_output(id, status, output)
                .await?;
        }
        if let (Some(tui), Some(start), Some(end)) = (
            &self.config.tui,
            report.start_time.filter(|&t| t != 0.0),
            report.end_time.filter(|&t| t != 0.0),
        ) {
            tui.set_task_timing(id.clone(), start as i64, end as i64);
        }
        self.calls().set_task_status(id, status, None).await
    }

    /// `printsBatchOutput`: a batch's output reaches the terminal as it comes
    fn prints_batch_output(&self) -> bool {
        self.config.prints_task_output && !self.config.tui_enabled
    }

    /// Whether a batch's output is captured: under log grouping, or where it
    /// is not printed as it comes
    pub(in crate::native::tasks::orchestrator) fn captures_batch_output(&self) -> bool {
        self.config.group_batch_output || !self.prints_batch_output()
    }

    /// `runBatch`'s end: the batch's results, rendered
    pub(in crate::native::tasks::orchestrator) async fn finish_batch(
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
        let CompleteBatch {
            results: Ordered(reports),
        } = parse(message)?;
        let mut results = Vec::with_capacity(reports.len());
        for (task_id, result) in reports {
            let report = result.report(task_id);
            let status = report.resolved_status();
            if let Some(t) = self.graph.idx(&report.task_id) {
                self.set_times(t, report.start_time, report.end_time);
            }
            results.push(TaskResult {
                task_id: report.task_id,
                status,
                code: if status == TaskStatus::Success { 0 } else { 1 },
                terminal_output: report.terminal_output,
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
                self.stamp_stopped_at(t);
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
                self.render_batch(&batch.id, Some(&fold), &[]).await?;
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
        self.render_batch(&batch.id, fold.as_ref(), &prints).await
    }

    /// `renderBatchOutputSafely`: the fold, if any, then each task through
    /// the life cycle. A log that cannot be read is warned of, and ends it.
    async fn render_batch(
        &self,
        batch_id: &str,
        fold: Option<&BatchFold<'_>>,
        prints: &[&TaskResult],
    ) -> anyhow::Result<()> {
        if let Some(fold) = fold {
            let log = fold.captured_output_path.map(|path| {
                std::fs::File::open(path)
                    .map(OpenFile)
                    .map_err(|e| format!("{path}: {e}"))
            });
            let failed = match &log {
                Some(Err(e)) => Some(e.clone()),
                _ => None,
            };
            let redirects: Vec<(String, TaskStatus)> = fold
                .redirects
                .iter()
                .filter_map(|&(id, status)| {
                    Some((self.printed_command(self.graph.idx(id)?), status))
                })
                .collect();
            self.calls().0.terminal(Entry::BatchFold {
                label: &fold.label,
                worst: fold.worst,
                grouping: self.config.group_batch_output,
                log,
                trailer: fold.trailer,
                redirects: &redirects,
            });
            if let Some(e) = failed {
                tracing::warn!("Could not render output for batch {batch_id}\n\n{e}");
                return Ok(());
            }
        }
        for r in prints {
            let output = r.terminal_output.as_deref().unwrap_or_default();
            self.calls()
                .print_task_terminal_output(&r.task_id, r.status, output)
                .await?;
        }
        Ok(())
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
            let mut st = self.state.borrow_mut();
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
            .map(|r| (r.task_id.as_str(), r.status))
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
        self.state
            .borrow_mut()
            .batch_logs
            .push((batch.id.clone(), path.to_string()));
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
