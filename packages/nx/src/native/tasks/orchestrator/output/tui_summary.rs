//! What the TUI leaves behind once it exits: each task's output and a summary.
//! It sits in JS's life cycle composite under the TUI.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Instant;

use indexmap::IndexSet;

use napi_derive::napi;

use super::{
    self as output, CROSS, ELLIPSIS, EXTENDED_LEFT_PAD, FAILED_TO_PRINT, LEFT_PAD, NEXT_TRACK, Out,
    OutputResult, OutputTask, SPACER, SQUARE, TICK, parse_status,
};
use crate::native::tasks::task_status::TaskStatus;
use crate::native::terminal::{self, EOL};
use crate::native::tui::components::tasks_list;

/// Tasks the orchestrator marks stopped or skipped, and the output the TUI
/// shows, from other threads; the summary applies them before its next call,
/// as JS's `setTaskStatus` and `appendTaskOutput` would land
#[derive(Clone, Default)]
pub struct SummaryStatuses(Arc<Mutex<Vec<Mark>>>);

enum Mark {
    Stopped(String),
    Skipped(String),
    Output(String, String),
}

impl SummaryStatuses {
    /// Keeps only a stop or a skip, as `setTaskStatus` does
    pub fn set(&self, task_id: &str, status: tasks_list::TaskStatus) {
        match status {
            tasks_list::TaskStatus::Stopped => self.push(Mark::Stopped(task_id.to_string())),
            tasks_list::TaskStatus::Skipped => self.push(Mark::Skipped(task_id.to_string())),
            _ => {}
        }
    }

    pub fn output(&self, task_id: &str, output: &str) {
        self.push(Mark::Output(task_id.to_string(), output.to_string()));
    }

    fn push(&self, mark: Mark) {
        self.0.lock().unwrap_or_else(|e| e.into_inner()).push(mark);
    }

    /// The output sent for `task_id` so far
    #[cfg(test)]
    pub fn output_of(&self, task_id: &str) -> String {
        let marks = self.0.lock().unwrap();
        marks
            .iter()
            .filter_map(|mark| match mark {
                Mark::Output(id, output) if id == task_id => Some(output.as_str()),
                _ => None,
            })
            .collect()
    }

    fn take(&self) -> Vec<Mark> {
        std::mem::take(&mut *self.0.lock().unwrap_or_else(|e| e.into_inner()))
    }
}

/// A JS `Set`: iterated in insertion order
type InsertionSet = IndexSet<String>;

#[cfg_attr(test, derive(serde::Deserialize), serde(rename_all = "camelCase"))]
pub struct TuiSummaryOptions {
    pub task_count: u32,
    /// `initiatingProject && targets?.length === 1`
    pub run_one: bool,
    pub initiating_project: Option<String>,
    /// run-one's one target
    pub target: Option<String>,
    /// A leaf of the task graph is continuous, so the run ends cancelled
    pub continuous_leaf: bool,
    /// `formatFlags(EXTENDED_LEFT_PAD, …)` of each override
    pub override_lines: Vec<String>,
    /// `!isNxCloudUsed(readNxJson())`: the `nx view-logs` hint may show
    pub view_logs: bool,
    /// `isLogGroupingEnabled()`
    pub grouping: bool,
    pub colors: bool,
}

#[napi]
pub struct TuiSummary {
    options: TuiSummaryOptions,
    start: Instant,
    time_taken: Option<String>,
    succeeded: usize,
    cached: usize,
    failures: usize,
    completed: usize,
    failed: InsertionSet,
    skipped: InsertionSet,
    in_progress: InsertionSet,
    stopped: InsertionSet,
    display_stopped: InsertionSet,
    chunks: HashMap<String, String>,
    outputs: HashMap<String, String>,
    statuses: HashMap<String, TaskStatus>,
    batch_logs: Vec<(String, String)>,
    started: InsertionSet,
    marks: SummaryStatuses,
}

#[napi]
impl TuiSummary {
    pub fn new(options: TuiSummaryOptions) -> Self {
        Self {
            options,
            start: Instant::now(),
            time_taken: None,
            succeeded: 0,
            cached: 0,
            failures: 0,
            completed: 0,
            failed: InsertionSet::new(),
            skipped: InsertionSet::new(),
            in_progress: InsertionSet::new(),
            stopped: InsertionSet::new(),
            display_stopped: InsertionSet::new(),
            chunks: HashMap::new(),
            outputs: HashMap::new(),
            statuses: HashMap::new(),
            batch_logs: vec![],
            started: InsertionSet::new(),
            marks: SummaryStatuses::default(),
        }
    }

    #[napi]
    pub fn start_tasks(&mut self, tasks: Vec<OutputTask>) {
        self.apply_marks();
        for OutputTask { id, .. } in tasks {
            self.chunks.entry(id.clone()).or_default();
            self.started.insert(id.clone());
            self.in_progress.insert(id);
        }
    }

    #[napi]
    pub fn append_task_output(&mut self, task_id: String, output: String) {
        self.apply_marks();
        self.append(&task_id, &output);
    }

    #[napi]
    pub fn print_task_terminal_output(
        &mut self,
        task: OutputTask,
        status: String,
        output: Option<String>,
    ) {
        self.apply_marks();
        let Some(status) = parse_status(&status) else {
            return;
        };
        let (task_id, output) = (task.id, output.unwrap_or_default());
        self.statuses.insert(task_id.clone(), status);
        if !output.is_empty() && !matches!(status, TaskStatus::Failure | TaskStatus::Success) {
            self.outputs.insert(task_id, output);
        }
    }

    /// Only stopped and skipped tasks change the summary
    #[napi]
    pub fn set_task_status(&mut self, task_id: String, status: tasks_list::TaskStatus) {
        self.apply_marks();
        match status {
            tasks_list::TaskStatus::Stopped => self.mark(task_id, true),
            tasks_list::TaskStatus::Skipped => self.mark(task_id, false),
            _ => {}
        }
    }

    #[napi]
    pub fn end_tasks(&mut self, results: Vec<OutputResult>) {
        self.apply_marks();
        for r in results {
            let task_id = r.task.id;
            self.completed += 1;
            self.in_progress.shift_remove(&task_id);
            self.skipped.shift_remove(&task_id);
            let Some(status) = parse_status(&r.status) else {
                continue;
            };
            self.statuses.insert(task_id.clone(), status);
            match status {
                TaskStatus::Stopped => {
                    self.stopped.insert(task_id.clone());
                }
                TaskStatus::RemoteCache
                | TaskStatus::LocalCache
                | TaskStatus::LocalCacheKeptExisting => {
                    self.cached += 1;
                    self.succeeded += 1;
                }
                TaskStatus::Success => self.succeeded += 1,
                TaskStatus::Failure => {
                    self.failures += 1;
                    self.failed.insert(task_id.clone());
                }
                TaskStatus::Skipped => {}
            }
            if let Some(output) = r.terminal_output {
                self.chunks.remove(&task_id);
                self.outputs.insert(task_id, output);
            }
        }
    }

    #[napi]
    pub fn batch_output_available(&mut self, batch_id: String, path: String) {
        self.apply_marks();
        self.batch_logs.push((batch_id, path));
    }

    #[napi]
    pub fn end_command(&mut self) {
        self.apply_marks();
        self.time_taken = Some(self.elapsed());
    }

    /// `targets` is `formatTargetsAndProjects`' text
    #[napi]
    pub fn print_summary(&mut self, targets: String, columns: Option<u32>) {
        self.apply_marks();
        let time = match &self.time_taken {
            Some(time) => time.clone(),
            None => {
                let time = self.elapsed();
                self.time_taken = Some(time.clone());
                time
            }
        };
        let mut out = Out::new(self.options.colors);
        if self.options.task_count == 0 {
            let line = out.nx_prefix("gray", "No tasks were run");
            out.write(&format!("\n{line}\n\n"), false);
        } else if self.options.run_one {
            self.run_one(&mut out, &targets, &time, columns);
        } else {
            self.run_many(&mut out, &targets, &time, columns);
        }
        terminal::send(out.pieces);
    }
}

impl TuiSummary {
    /// Where the orchestrator reports stopped and skipped tasks
    pub fn marks(&self) -> SummaryStatuses {
        self.marks.clone()
    }

    fn apply_marks(&mut self) {
        for mark in self.marks.take() {
            match mark {
                Mark::Stopped(task_id) => self.mark(task_id, true),
                Mark::Skipped(task_id) => self.mark(task_id, false),
                Mark::Output(task_id, output) => self.append(&task_id, &output),
            }
        }
    }

    /// Output after `endTasks` is dropped, as JS drops it
    fn append(&mut self, task_id: &str, output: &str) {
        if let Some(chunks) = self.chunks.get_mut(task_id) {
            chunks.push_str(output);
        }
    }

    fn mark(&mut self, task_id: String, stopped: bool) {
        self.in_progress.shift_remove(&task_id);
        if stopped {
            self.display_stopped.insert(task_id);
        } else {
            self.statuses.insert(task_id.clone(), TaskStatus::Skipped);
            self.skipped.insert(task_id);
        }
    }

    fn elapsed(&self) -> String {
        super::dynamic::pretty_time(self.start.elapsed())
    }

    fn total(&self) -> usize {
        self.options.task_count as usize
    }

    fn output_of(&self, id: &str) -> &str {
        self.outputs
            .get(id)
            .or_else(|| self.chunks.get(id))
            .map_or("", String::as_str)
    }

    fn failure(&self) -> bool {
        self.succeeded != self.total()
    }

    fn cancelled(&self) -> bool {
        !self.stopped.is_empty() || !self.in_progress.is_empty() || self.options.continuous_leaf
    }

    /// `console.log`
    fn log(out: &mut Out, line: &str) {
        out.write(&format!("{line}\n"), false);
    }

    fn separator(&self, out: &mut Out, columns: Option<u32>) {
        let color = if self.failure() { "red" } else { "green" };
        let line = out.separator_line(color, columns);
        for line in ["", &line, ""] {
            Self::log(out, line);
        }
    }

    fn cached_row(&self, out: &Out) -> Option<String> {
        (self.cached > 0).then(|| {
            out.paint(
                "dim",
                &format!(
                    "{EOL}Nx read the output from the cache instead of running the command for {} out of {} tasks.",
                    self.cached,
                    self.total()
                ),
            )
        })
    }

    fn batch_log_rows(&self, out: &Out) -> Vec<String> {
        let mut rows = vec![
            format!("{LEFT_PAD}{}", out.paint("dim", "Batch worker logs:")),
            String::new(),
        ];
        rows.extend(self.batch_logs.iter().map(|(id, path)| {
            format!(
                "{EXTENDED_LEFT_PAD}{}",
                out.paint("dim", &format!("- {id}: {path}"))
            )
        }));
        rows
    }

    fn succeeded_row(&self, out: &Out) -> String {
        format!(
            "{LEFT_PAD}{}{SPACER}{}/{} succeeded {}",
            out.paint("dim", TICK),
            self.succeeded,
            self.total(),
            out.paint("dim", &format!("[{} read from cache]", self.cached))
        )
    }

    fn id_rows(out: &Out, ids: &[&String], join: &str) -> String {
        ids.iter()
            .map(|id| {
                format!(
                    "{EXTENDED_LEFT_PAD}{} {}",
                    out.paint("red", "-"),
                    out.command_of(id)
                )
            })
            .collect::<Vec<_>>()
            .join(join)
    }

    fn run_one(&self, out: &mut Out, targets: &str, time: &str, columns: Option<u32>) {
        for id in self.started.iter() {
            let status = self.statuses.get(id).copied();
            if status == Some(TaskStatus::Skipped) {
                continue;
            }
            out.command_output_of(id, status, self.output_of(id), self.options.grouping);
        }
        self.separator(out, columns);
        let bold = |text: &str| out.paint("bold", text);
        let target = self.options.target.as_deref().unwrap_or("");
        let initiating = self.options.initiating_project.as_deref().unwrap_or("");
        let time = out.paint("dim", &format!(" ({time})"));
        if !self.failure() && !self.cancelled() {
            let text = out.paint("green", &format!("Successfully ran {targets}"));
            let mut lines = vec![out.nx_prefix("green", &format!("{text}{time}"))];
            lines.extend(output::override_rows(
                out,
                &self.options.override_lines,
                "green",
            ));
            lines.extend(self.cached_row(out));
            let text = out.paint("green", &lines.join(EOL));
            Self::log(out, &text);
        } else if !self.cancelled() {
            let mut text = format!(
                "Ran target {} for project {}",
                bold(target),
                bold(initiating)
            );
            if self.total() > 1 {
                let others = (self.total() - 1).to_string();
                text.push_str(&format!(" and {} task(s) they depend on", bold(&others)));
            }
            let text = out.paint("red", &text);
            let mut lines = vec![out.nx_prefix("red", &format!("{text}{time}"))];
            lines.extend(output::override_rows(
                out,
                &self.options.override_lines,
                "red",
            ));
            lines.push(String::new());
            lines.push(format!(
                "{LEFT_PAD}{}{SPACER}{}/{} failed",
                out.paint("red", CROSS),
                self.failures,
                self.total()
            ));
            lines.push(self.succeeded_row(out));
            if !self.skipped.is_empty() {
                lines.push(format!(
                    "{LEFT_PAD}{}{SPACER}{}/{} skipped",
                    out.paint("yellow", NEXT_TRACK),
                    self.skipped.len(),
                    self.total()
                ));
            }
            if !self.batch_logs.is_empty() {
                lines.push(String::new());
                lines.extend(self.batch_log_rows(out));
            }
            lines.extend(output::view_logs(
                out,
                self.failures,
                self.options.view_logs,
            ));
            let text = out.paint("red", &lines.join(EOL));
            Self::log(out, &text);
        } else {
            let text = out.paint(
                "red",
                &format!(
                    "Cancelled running target {} for project {}",
                    bold(target),
                    bold(initiating)
                ),
            );
            let mut lines = vec![out.nx_prefix("red", &format!("{text}{time}"))];
            if !self.batch_logs.is_empty() {
                lines.push(String::new());
                lines.extend(self.batch_log_rows(out));
            }
            Self::log(out, &lines.join(EOL));
        }
        Self::log(out, "");
    }

    fn run_many(&self, out: &mut Out, targets: &str, time: &str, columns: Option<u32>) {
        Self::log(out, "");
        let mut ids: Vec<&String> = self.started.iter().collect();
        ids.extend(self.skipped.iter().filter(|id| !self.started.contains(*id)));
        let is_failure =
            |id: &String| matches!(self.statuses.get(id), None | Some(TaskStatus::Failure));
        ids.sort_by_key(|id| is_failure(id));
        let gray_run = out.paint("gray", "nx run ");
        let mut checklist = vec![];
        for id in ids {
            let status = self.statuses.get(id).copied();
            let line = |icon: String, note: Option<&str>| {
                let note = note.map_or(String::new(), |n| format!("  {}", out.paint("dim", n)));
                format!("{LEFT_PAD}{icon}{SPACER}{gray_run}{id}{note}")
            };
            let shows_output = self.display_stopped.contains(id)
                || matches!(status, None | Some(TaskStatus::Stopped));
            if shows_output || status == Some(TaskStatus::Failure) {
                let icon = if shows_output {
                    out.paint("cyan", SQUARE)
                } else {
                    out.paint("red", CROSS)
                };
                checklist.push(line(icon, None));
                out.command_output_of(id, status, self.output_of(id), self.options.grouping);
                out.newline(false);
                continue;
            }
            let tick = out.paint("green", TICK);
            checklist.push(match status {
                Some(TaskStatus::LocalCache) => line(tick, Some("[local cache]")),
                Some(TaskStatus::LocalCacheKeptExisting) => {
                    line(tick, Some("[existing outputs match the cache, left as is]"))
                }
                Some(TaskStatus::RemoteCache) => line(tick, Some("[remote cache]")),
                Some(TaskStatus::Success) => line(tick, None),
                _ => line(out.paint("yellow", NEXT_TRACK), None),
            });
        }
        Self::log(out, "");
        for line in &checklist {
            Self::log(out, line);
        }
        self.separator(out, columns);
        let time = out.paint("dim", &out.paint("white", &format!(" ({time})")));
        let total = self.total();
        if self.succeeded == total {
            let text = out.paint("green", &format!("Successfully ran {targets}"));
            let mut rows = vec![out.nx_prefix("green", &format!("{text}{time}"))];
            rows.extend(output::override_rows(
                out,
                &self.options.override_lines,
                "green",
            ));
            rows.extend(self.cached_row(out));
            Self::log(out, &rows.join(EOL));
        } else {
            let verb = if self.cancelled() {
                "Cancelled while running"
            } else {
                "Ran"
            };
            let text = out.paint("red", &format!("{verb} {targets}"));
            let mut rows = vec![out.nx_prefix("red", &format!("{text}{time}"))];
            rows.extend(output::override_rows(
                out,
                &self.options.override_lines,
                "red",
            ));
            rows.push(String::new());
            let display_completed = self.completed - self.stopped.len().min(self.completed);
            let mut in_progress: Vec<&String> = self.in_progress.iter().collect();
            in_progress.extend(
                self.stopped
                    .iter()
                    .filter(|id| !self.in_progress.contains(*id)),
            );
            if self.succeeded > 0 {
                rows.extend([out.paint("dim", &self.succeeded_row(out)), String::new()]);
            }
            if self.failures > 0 {
                let shown: Vec<&String> = self.failed.iter().take(FAILED_TO_PRINT).collect();
                rows.extend([
                    format!(
                        "{LEFT_PAD}{}{SPACER}{}/{total} targets failed, including the following:",
                        out.paint("red", CROSS),
                        self.failures
                    ),
                    String::new(),
                    Self::id_rows(out, &shown, "\n"),
                    String::new(),
                ]);
                if self.failed.len() > FAILED_TO_PRINT {
                    rows.push(out.paint(
                        "dim",
                        &format!(
                            "{EXTENDED_LEFT_PAD}...and {} more...",
                            self.failed.len() - FAILED_TO_PRINT
                        ),
                    ));
                }
            }
            if !self.skipped.is_empty() {
                let line = format!(
                    "{LEFT_PAD}{}{SPACER}{}/{total} targets were skipped.",
                    out.paint("yellow", NEXT_TRACK),
                    self.skipped.len()
                );
                rows.extend([out.paint("dim", &line), String::new()]);
            }
            if display_completed != total {
                let remaining = total as i64 - display_completed as i64 - self.skipped.len() as i64;
                if !in_progress.is_empty() {
                    rows.extend([
                        format!(
                            "{LEFT_PAD}{}{SPACER}{}/{total} targets were in progress, including the following:",
                            out.paint("red", ELLIPSIS),
                            in_progress.len()
                        ),
                        String::new(),
                        Self::id_rows(out, &in_progress, EOL),
                        String::new(),
                    ]);
                }
                let not_started = remaining - in_progress.len() as i64;
                if not_started > 0 {
                    let line = format!(
                        "{LEFT_PAD}{}{SPACER}{not_started}/{total} targets had not started.",
                        out.paint("red", ELLIPSIS)
                    );
                    rows.extend([out.paint("dim", &line), String::new()]);
                }
            }
            if !self.batch_logs.is_empty() {
                rows.extend(self.batch_log_rows(out));
                rows.push(String::new());
            }
            rows.extend(output::view_logs(
                out,
                self.failed.len(),
                self.options.view_logs,
            ));
            let text = out.paint("red", &rows.join(EOL));
            Self::log(out, &text);
        }
        Self::log(out, "");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::native::terminal::Piece;

    fn tasks(ids: &[&str]) -> Vec<OutputTask> {
        ids.iter()
            .map(|id| OutputTask {
                id: id.to_string(),
                hash: None,
            })
            .collect()
    }

    fn run_many(task_count: u32) -> TuiSummary {
        TuiSummary::new(TuiSummaryOptions {
            task_count,
            run_one: false,
            initiating_project: None,
            target: None,
            continuous_leaf: false,
            override_lines: vec![],
            view_logs: true,
            grouping: false,
            colors: false,
        })
    }

    #[test]
    fn a_task_s_shown_output_stands_in_until_its_own_arrives() {
        let mut summary = run_many(1);
        summary.start_tasks(tasks(&["serve:t"]));
        summary.marks().output("serve:t", "boom\n");
        summary.end_command();
        assert_eq!(summary.output_of("serve:t"), "boom\n");
    }

    #[test]
    fn applies_the_orchestrator_s_marks_before_its_next_call() {
        let mut summary = run_many(2);
        summary.start_tasks(tasks(&["a:t", "b:t"]));
        let marks = summary.marks();
        marks.set("a:t", tasks_list::TaskStatus::Stopped);
        marks.set("b:t", tasks_list::TaskStatus::Skipped);
        marks.set("b:t", tasks_list::TaskStatus::Success);
        assert_eq!(summary.in_progress.len(), 2);
        summary.end_command();
        assert!(summary.in_progress.is_empty());
        assert!(summary.display_stopped.contains("a:t"));
        assert!(summary.skipped.contains("b:t"));
        assert_eq!(summary.statuses.get("b:t"), Some(&TaskStatus::Skipped));

        let mut summary = run_many(1);
        summary.start_tasks(tasks(&["a:t"]));
        summary.marks().set("a:t", tasks_list::TaskStatus::Skipped);
        summary.end_tasks(vec![]);
        assert!(summary.skipped.contains("a:t"));

        let mut summary = run_many(1);
        summary.start_tasks(tasks(&["a:t"]));
        summary.marks().set("a:t", tasks_list::TaskStatus::Skipped);
        summary.print_summary("t".into(), None);
        assert!(summary.skipped.contains("a:t"));
    }

    #[test]
    fn summarizes_a_cancelled_run_many_as_the_tui_summary_does() {
        let mut summary = run_many(3);
        summary.start_tasks(tasks(&["a:t", "b:t", "c:t"]));
        let result = |id: &str, status: &str, output: &str| OutputResult {
            task: tasks(&[id]).remove(0),
            status: status.into(),
            terminal_output: Some(output.into()),
        };
        summary.end_tasks(vec![
            result("a:t", "success", "a"),
            result("b:t", "failure", "boom"),
        ]);
        summary.time_taken = Some("1s".into());
        let mut out = Out::new(false);
        summary.run_many(&mut out, "t for 3 projects", "1s", None);
        let text: String = out
            .pieces
            .into_iter()
            .map(|piece| match piece {
                Piece::Text { text, .. } => String::from_utf8(text).unwrap(),
                piece => panic!("{piece:?}"),
            })
            .collect::<String>()
            .replace(EOL, "\n");
        let square = SQUARE;
        assert_eq!(
            text,
            format!(
                "\n\n> nx run b:t\n\nboom\n\n> nx run c:t\n\n\n\n   {TICK}  nx run a:t\n   {CROSS}  nx run b:t\n   {square}  nx run c:t\n\n\n\n \
                 NX   Cancelled while running t for 3 projects (1s)\n\n   {TICK}  1/3 succeeded [0 read from cache]\n\n   \
                 {CROSS}  1/3 targets failed, including the following:\n\n      - nx run b:t\n\n   \
                 {ELLIPSIS}  1/3 targets were in progress, including the following:\n\n      - nx run c:t\n\n\n"
            )
        );
    }
}
