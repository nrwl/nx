//! The dynamic terminal life cycles, run-one's and run-many's: a footer
//! redrawn in place every 100ms. JS's `RustDynamicOutputLifeCycle` calls them.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use napi_derive::napi;

use super::host::TaskStatus;
use super::terminal::{self, EOL, Out};

const LEFT_PAD: &str = "   ";
const SPACER: &str = "  ";
const EXTENDED_LEFT_PAD: &str = "      ";
/// cli-spinners' `dots`
const DOTS: [&str; 10] = [
    "\u{280b}", "\u{2819}", "\u{2839}", "\u{2838}", "\u{283c}", "\u{2834}", "\u{2826}", "\u{2827}",
    "\u{2807}", "\u{280f}",
];
// figures, which draws some plainer on Windows
const TICK: &str = if cfg!(windows) {
    "\u{221a}"
} else {
    "\u{2714}"
};
const CROSS: &str = if cfg!(windows) { "\u{d7}" } else { "\u{2716}" };
const ELLIPSIS: &str = if cfg!(windows) { "..." } else { "\u{2026}" };
const ARROW_RIGHT: &str = "\u{2192}";
const NEXT_TRACK: &str = "\u{23ed}";
const FAILED_TO_PRINT: usize = 5;

#[napi(object)]
#[cfg_attr(test, derive(serde::Deserialize), serde(rename_all = "camelCase"))]
pub struct NativeDynamicTask {
    pub id: String,
    pub project: String,
}

#[napi(object)]
#[cfg_attr(test, derive(serde::Deserialize), serde(rename_all = "camelCase"))]
pub struct NativeDynamicOutputOptions {
    pub run_one: bool,
    pub tasks: Vec<NativeDynamicTask>,
    pub initiating_project: Option<String>,
    /// run-one's first task's target
    pub target_name: String,
    /// `formatTargetsAndProjects`' text
    pub targets: String,
    /// run-many's `projectNames.length`
    pub project_count: u32,
    /// `formatFlags(EXTENDED_LEFT_PAD, …)` of each override
    pub override_lines: Vec<String>,
    /// run-many's `overrides.verbose === true`
    pub verbose: bool,
    /// `args.parallel`, when an integer
    pub parallel: Option<u32>,
    /// `!isNxCloudUsed(readNxJson())`: the `nx view-logs` hint may show
    pub view_logs: bool,
    /// `isLogGroupingEnabled()`
    pub grouping: bool,
    pub colors: bool,
    pub columns: Option<u32>,
}

#[napi(object)]
#[cfg_attr(test, derive(serde::Deserialize), serde(rename_all = "camelCase"))]
pub struct NativeDynamicResult {
    pub task_id: String,
    pub status: String,
}

#[derive(Clone, Copy, PartialEq)]
enum RunOneState {
    ExecutingDependentTargets,
    ExecutingInitiatingProjectTarget,
    Completed,
}

#[derive(Clone, Copy, PartialEq)]
enum Row {
    Pending,
    Running,
    Ended,
}

pub(super) struct State {
    options: NativeDynamicOutputOptions,
    index: HashMap<String, usize>,
    start: Instant,
    rows: Vec<Row>,
    started_at: HashMap<usize, Instant>,
    outputs: HashMap<usize, String>,
    failed: Vec<usize>,
    stopped: Vec<usize>,
    completed: usize,
    succeeded: usize,
    failures: usize,
    stops: usize,
    cached: usize,
    frame: usize,
    /// Lines of the footer below the cursor's anchor
    footer_lines: usize,
    has_task_output: bool,
    run_one_state: RunOneState,
    /// `setInterval` was called; once cleared it is never set again
    ticker_started: bool,
    ticking: bool,
    stopped_by_signal: bool,
}

#[napi]
pub struct NativeDynamicOutput(Arc<Mutex<State>>);

fn parse_status(status: &str) -> Option<TaskStatus> {
    serde_json::from_value(serde_json::Value::String(status.into())).ok()
}

/// `prettyTime` of an elapsed time, with no smallest unit
pub(super) fn pretty_time(elapsed: Duration) -> String {
    const SCALE: [(&str, f64); 8] = [
        ("w", 6048e11),
        ("d", 864e11),
        ("h", 36e11),
        ("m", 6e10),
        ("s", 1e9),
        ("ms", 1e6),
        ("\u{3bc}s", 1e3),
        ("ns", 1.0),
    ];
    let nanos = elapsed.as_nanos() as f64;
    SCALE
        .iter()
        .find(|(_, step)| nanos / step >= 1.0)
        .map(|(unit, step)| format!("{}{unit}", (nanos / step).round()))
        .unwrap_or_default()
}

#[napi]
impl NativeDynamicOutput {
    #[napi(constructor)]
    pub fn new(options: NativeDynamicOutputOptions) -> Self {
        let index = options
            .tasks
            .iter()
            .enumerate()
            .map(|(i, t)| (t.id.clone(), i))
            .collect();
        Self(Arc::new(Mutex::new(State {
            rows: vec![Row::Pending; options.tasks.len()],
            options,
            index,
            start: Instant::now(),
            started_at: HashMap::new(),
            outputs: HashMap::new(),
            failed: vec![],
            stopped: vec![],
            completed: 0,
            succeeded: 0,
            failures: 0,
            stops: 0,
            cached: 0,
            frame: 0,
            footer_lines: 0,
            has_task_output: false,
            run_one_state: RunOneState::ExecutingDependentTargets,
            ticker_started: false,
            ticking: false,
            stopped_by_signal: false,
        })))
    }

    pub(super) fn lock(&self) -> MutexGuard<'_, State> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Whether rendering is done, as run-many's is with no projects
    #[napi]
    pub fn start_command(&self) -> bool {
        let mut state = self.lock();
        let mut out = state.out();
        let done = state.start_command(&mut out);
        terminal::send(out.pieces);
        done
    }

    #[napi]
    pub fn end_command(&self) {
        let mut state = self.lock();
        state.ticking = false;
        let mut out = state.out();
        if state.options.run_one {
            state.end_run_one(&mut out);
        } else {
            state.end_run_many(&mut out);
        }
        terminal::send(out.pieces);
    }

    #[napi]
    pub fn start_tasks(&self, task_ids: Vec<String>) {
        let mut state = self.lock();
        let mut out = state.out();
        let tasks: Vec<usize> = task_ids
            .iter()
            .filter_map(|id| state.index.get(id).copied())
            .collect();
        let now = Instant::now();
        for &task in &tasks {
            state.started_at.insert(task, now);
            state.rows[task] = Row::Running;
        }
        if state.options.run_one {
            state.start_run_one_tasks(&mut out, &tasks);
        }
        terminal::send(out.pieces);
        let ticks =
            !state.options.run_one || state.run_one_state == RunOneState::ExecutingDependentTargets;
        if !state.ticker_started && ticks {
            state.ticker_started = true;
            state.ticking = true;
            drop(state);
            self.tick();
        }
    }

    #[napi]
    pub fn print_task_terminal_output(&self, task_id: String, status: String, output: String) {
        let mut state = self.lock();
        let (Some(&task), Some(status)) = (state.index.get(&task_id), parse_status(&status)) else {
            return;
        };
        if state.options.run_one && state.is_initiating(task) {
            let mut out = state.out();
            out.command_output(&task_id, status, &output, state.options.grouping);
            terminal::send(out.pieces);
        } else {
            state.outputs.insert(task, output);
        }
    }

    #[napi]
    pub fn end_tasks(&self, results: Vec<NativeDynamicResult>) {
        let mut state = self.lock();
        let mut out = state.out();
        for r in results {
            let (Some(&task), Some(status)) =
                (state.index.get(&r.task_id), parse_status(&r.status))
            else {
                continue;
            };
            state.end_task(&mut out, task, status);
        }
        terminal::send(out.pieces);
    }

    #[napi]
    pub fn set_columns(&self, columns: Option<u32>) {
        self.lock().options.columns = columns;
    }

    /// `clearInterval`, for an exit or the end of rendering
    #[napi]
    pub fn stop(&self) {
        self.lock().ticking = false;
    }

    #[napi]
    pub fn stop_by_signal(&self) {
        let mut state = self.lock();
        state.stopped_by_signal = true;
        state.ticking = false;
    }
}

impl NativeDynamicOutput {
    fn tick(&self) {
        if cfg!(test) {
            return;
        }
        let state = Arc::downgrade(&self.0);
        std::thread::Builder::new()
            .name("nx-terminal-ticker".into())
            .spawn(move || {
                loop {
                    std::thread::sleep(Duration::from_millis(100));
                    let Some(state) = state.upgrade() else { return };
                    let mut state = state.lock().unwrap_or_else(|e| e.into_inner());
                    if !state.render_tick() {
                        return;
                    }
                }
            })
            .ok();
    }
}

impl State {
    /// One redraw of the ticker, unless it has stopped
    pub(super) fn render_tick(&mut self) -> bool {
        if !self.ticking {
            return false;
        }
        let mut out = self.out();
        if self.options.run_one {
            self.render_dependent_targets(&mut out, true);
        } else {
            self.render_rows(&mut out);
        }
        terminal::send(out.pieces);
        true
    }
}

impl State {
    fn out(&self) -> Out {
        Out::new(self.options.colors)
    }

    fn total(&self) -> usize {
        self.options.tasks.len()
    }

    fn id(&self, task: usize) -> &str {
        &self.options.tasks[task].id
    }

    fn is_initiating(&self, task: usize) -> bool {
        self.options.initiating_project.as_deref()
            == Some(self.options.tasks[task].project.as_str())
    }

    fn next_frame(&mut self) -> &'static str {
        self.frame = if self.frame >= DOTS.len() - 1 {
            0
        } else {
            self.frame + 1
        };
        DOTS[self.frame]
    }

    fn move_to_footer(&self, out: &mut Out) {
        out.write("\x1b[1G", false);
        if self.footer_lines > 0 {
            out.write(&format!("\x1b[{}A", self.footer_lines), false);
        }
    }

    /// `renderPinnedFooter`, and run-one's `renderLines`
    fn render_footer(&mut self, out: &mut Out, mut lines: Vec<String>, color: &str, divider: bool) {
        let mut extra = 0;
        if divider {
            for line in ["", &out.separator_line(color, self.options.columns), ""] {
                out.overwrite(line);
            }
            extra = 3;
        }
        // run-one's dependency lines have no gap under them
        if divider || !self.options.run_one {
            lines.push(String::new());
        }
        for line in &lines {
            out.overwrite(line);
        }
        self.footer_lines = lines.len() + extra;
        out.write("\x1b[0J", false);
    }

    fn override_rows(&self, out: &Out, color: &str) -> Vec<String> {
        if self.options.override_lines.is_empty() {
            return vec![];
        }
        let dim = |text: &str| out.paint("dim", &out.paint(color, text));
        let mut rows = vec![
            String::new(),
            format!("{EXTENDED_LEFT_PAD}{}", dim("With additional flags:")),
        ];
        rows.extend(self.options.override_lines.iter().map(|line| dim(line)));
        rows
    }

    fn cached_rows(&self, out: &Out) -> Option<String> {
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

    fn view_logs(&self, out: &Out, failed: usize) -> Vec<String> {
        if failed >= 2 && self.options.view_logs {
            let hint = " Hint: Try \"nx view-logs\" to get structured, searchable errors logs in your browser.";
            vec![String::new(), out.paint("dim", hint)]
        } else {
            vec![]
        }
    }

    fn time_taken(&self) -> String {
        pretty_time(self.start.elapsed())
    }

    fn start_command(&mut self, out: &mut Out) -> bool {
        if self.options.run_one {
            self.render_dependent_targets(out, true);
            return false;
        }
        if self.options.project_count == 0 {
            let text = format!("No projects with {} were run", self.options.targets);
            let line = out.nx_prefix("gray", &text);
            let has_divider = self.has_task_output;
            self.render_footer(out, vec![String::new(), line], "cyan", has_divider);
            return true;
        }
        let has_divider = self.has_task_output;
        self.render_footer(out, vec![], "cyan", has_divider);
        false
    }

    fn end_task(&mut self, out: &mut Out, task: usize, status: TaskStatus) {
        self.completed += 1;
        self.rows[task] = Row::Ended;
        match status {
            TaskStatus::RemoteCache
            | TaskStatus::LocalCache
            | TaskStatus::LocalCacheKeptExisting => {
                self.cached += 1;
                self.succeeded += 1;
            }
            TaskStatus::Success => self.succeeded += 1,
            TaskStatus::Failure => {
                self.failures += 1;
                if !self.failed.contains(&task) {
                    self.failed.push(task);
                }
            }
            TaskStatus::Stopped => {
                self.stops += 1;
                if !self.stopped.contains(&task) {
                    self.stopped.push(task);
                }
            }
            TaskStatus::Skipped => {}
        }
        if self.options.run_one {
            if status == TaskStatus::Failure && !self.is_initiating(task) {
                self.ticking = false;
                self.render_dependent_targets(out, false);
                out.newline(false);
                out.separator("red", self.options.columns);
                out.newline(false);
                let output = self.outputs.get(&task).cloned().unwrap_or_default();
                let id = self.id(task).to_string();
                out.command_output(&id, status, &output, self.options.grouping);
            }
            self.outputs.remove(&task);
        } else {
            self.print_task_result(out, task, status);
        }
    }

    // run-many

    fn completed_line(out: &mut Out, line: &str) {
        out.overwrite(&format!("{LEFT_PAD}{line}"));
    }

    fn output_block(out: &mut Out, output: &str) {
        let output = output.trim_start();
        let mut lines: Vec<&str> = output
            .split('\n')
            .map(|l| l.strip_suffix('\r').unwrap_or(l))
            .collect();
        let trailing = lines.iter().rev().take_while(|l| l.is_empty()).count();
        if trailing > 1 {
            lines.truncate(lines.len() - (trailing - 1));
        }
        lines.push("");
        for line in lines {
            out.overwrite(&format!("{EXTENDED_LEFT_PAD}{line}"));
        }
    }

    fn print_task_result(&mut self, out: &mut Out, task: usize, status: TaskStatus) {
        self.move_to_footer(out);
        if !self.has_task_output {
            out.newline(false);
        }
        self.has_task_output = true;
        let id = self.id(task).to_string();
        let tick = out.paint("green", TICK);
        let command = out.command_of(&id);
        let output = self.outputs.remove(&task).unwrap_or_default();
        let cache_note = match status {
            TaskStatus::LocalCache => Some("[local cache]"),
            TaskStatus::LocalCacheKeptExisting => {
                Some("[existing outputs match the cache, left as is]")
            }
            TaskStatus::RemoteCache => Some("[remote cache]"),
            _ => None,
        };
        if let Some(note) = cache_note {
            let line = format!("{tick}{SPACER}{command}  {}", out.paint("dim", note));
            Self::completed_line(out, &line);
            if self.options.verbose {
                Self::output_block(out, &output);
            }
        } else if status == TaskStatus::Success {
            let started = self.started_at.get(&task).copied().unwrap_or(self.start);
            let time = out.paint("dim", &format!(" ({})", pretty_time(started.elapsed())));
            Self::completed_line(out, &format!("{tick}{SPACER}{command}{time}"));
            if self.options.verbose {
                Self::output_block(out, &output);
            }
        } else if status == TaskStatus::Failure {
            out.newline(false);
            out.newline(false);
            let cross = out.paint("red", CROSS);
            let command = out.command_of(&out.paint("red", &id));
            Self::completed_line(out, &format!("{cross}{SPACER}{command}"));
            Self::output_block(out, &output);
        }
        let has_divider = self.has_task_output;
        self.render_footer(out, vec![], "cyan", has_divider);
        self.render_rows(out);
    }

    fn render_rows(&mut self, out: &mut Out) {
        let frame = self.next_frame();
        let mut rows = vec![String::new()];
        let running: Vec<usize> = (0..self.total())
            .filter(|&i| self.rows[i] == Row::Running)
            .collect();
        let remaining = self.total() - self.completed.min(self.total());
        if !running.is_empty() {
            let parallel = if running.len() > 1 {
                " in parallel"
            } else {
                ""
            };
            rows.push(out.paint(
                "dim",
                &format!(
                    "{LEFT_PAD}{}{SPACER}Executing {}/{remaining} remaining tasks{parallel}...",
                    out.paint("cyan", ARROW_RIGHT),
                    running.len()
                ),
            ));
            rows.push(String::new());
            for &task in &running {
                rows.push(format!(
                    "{LEFT_PAD}{}{SPACER}{}",
                    out.paint("dim", &out.paint("cyan", frame)),
                    out.command_of(self.id(task))
                ));
            }
            if let Some(parallel) = self.options.parallel.map(|p| p as usize)
                && self.completed != self.total()
                && running.len() < parallel
                && remaining >= parallel
            {
                rows.extend((running.len()..parallel).map(|_| String::new()));
            }
        }
        if self.succeeded > 0 || self.failures > 0 {
            rows.push(String::new());
        }
        if self.succeeded > 0 {
            rows.push(format!(
                "{LEFT_PAD}{}{SPACER}{}/{} succeeded {}",
                out.paint("green", TICK),
                self.succeeded,
                self.completed,
                out.paint("dim", &format!("[{} read from cache]", self.cached))
            ));
        }
        if self.failures > 0 {
            rows.push(format!(
                "{LEFT_PAD}{}{SPACER}{}/{} failed",
                out.paint("red", CROSS),
                self.failures,
                self.completed
            ));
        }
        self.move_to_footer(out);
        let has_divider = self.has_task_output;
        if rows.len() > 1 {
            let text = out.paint("cyan", &format!("Running {}", self.options.targets));
            let mut lines = vec![out.nx_prefix("cyan", &text)];
            lines.extend(self.override_rows(out, "cyan"));
            lines.extend(rows);
            if !self.has_task_output {
                lines.insert(0, String::new());
            }
            self.render_footer(out, lines, "cyan", has_divider);
        } else {
            self.render_footer(out, vec![], "cyan", has_divider);
        }
    }

    fn task_id_rows(&self, out: &Out, tasks: &[usize]) -> String {
        tasks
            .iter()
            .map(|&t| {
                format!(
                    "{EXTENDED_LEFT_PAD}{} {}",
                    out.paint("red", "-"),
                    out.command_of(self.id(t))
                )
            })
            .collect::<Vec<_>>()
            .join("\n")
    }

    fn end_run_many(&mut self, out: &mut Out) {
        let time = self.time_taken();
        self.move_to_footer(out);
        let has_divider = self.has_task_output;
        let total = self.total();
        if total == 0 {
            let line = out.nx_prefix("gray", "No tasks were run");
            self.render_footer(out, vec![line], "cyan", has_divider);
            return;
        }
        let time = out.paint("dim", &out.paint("white", &format!(" ({time})")));
        if self.succeeded == total {
            let text = out.paint(
                "green",
                &format!("Successfully ran {}", self.options.targets),
            );
            let mut lines = vec![out.nx_prefix("green", &format!("{text}{time}"))];
            lines.extend(self.override_rows(out, "green"));
            lines.extend(self.cached_rows(out));
            self.render_footer(out, lines, "green", has_divider);
            return;
        }
        let text = out.paint("red", &format!("Ran {}", self.options.targets));
        let mut rows = vec![out.nx_prefix("red", &format!("{text}{time}"))];
        rows.extend(self.override_rows(out, "red"));
        if self.succeeded > 0 {
            let line = format!(
                "{LEFT_PAD}{}{SPACER}{}/{total} succeeded {}",
                out.paint("dim", TICK),
                self.succeeded,
                out.paint("dim", &format!("[{} read from cache]", self.cached))
            );
            rows.extend([String::new(), out.paint("dim", &line)]);
        }
        if self.failures > 0 {
            let shown = &self.failed[..self.failed.len().min(FAILED_TO_PRINT)];
            rows.extend([
                String::new(),
                format!(
                    "{LEFT_PAD}{}{SPACER}{}/{total} targets failed, including the following:",
                    out.paint("red", CROSS),
                    self.failures
                ),
                String::new(),
                self.task_id_rows(out, shown),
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
        if !self.stopped.is_empty() {
            rows.extend([
                String::new(),
                format!(
                    "{LEFT_PAD}{}{SPACER}{}/{total} targets were in progress, including the following:",
                    out.paint("red", ELLIPSIS),
                    self.stopped.len()
                ),
                String::new(),
                self.task_id_rows(out, &self.stopped),
            ]);
        }
        let not_run = total.saturating_sub(self.completed);
        if not_run > 0 {
            let line = if self.stopped_by_signal {
                format!(
                    "{LEFT_PAD}{}{SPACER}{not_run}/{total} targets had not started.",
                    out.paint("red", ELLIPSIS)
                )
            } else {
                format!(
                    "{LEFT_PAD}{}{SPACER}{not_run}/{total} targets were skipped.",
                    out.paint("yellow", NEXT_TRACK)
                )
            };
            rows.extend([String::new(), out.paint("dim", &line)]);
        }
        rows.extend(self.view_logs(out, self.failed.len()));
        self.render_footer(out, rows, "red", has_divider);
    }

    // run-one

    fn not_from_initiating(&self) -> usize {
        (0..self.total())
            .filter(|&i| !self.is_initiating(i))
            .count()
    }

    fn render_dependent_targets(&mut self, out: &mut Out, divider: bool) {
        let not_from = self.not_from_initiating();
        if not_from == 0 {
            return;
        }
        let frame = self.next_frame();
        let mut lines = vec![String::new()];
        let remaining = not_from as i64 - self.completed as i64;
        if self.run_one_state == RunOneState::ExecutingDependentTargets && self.failures == 0 {
            let initiating = self.options.initiating_project.as_deref().unwrap_or("");
            lines.push(format!(
                "{LEFT_PAD}{}{SPACER}{} {initiating}{}",
                out.paint("cyan", frame),
                out.paint(
                    "dim",
                    &format!(
                        "Nx is waiting on {remaining} dependent project tasks before running tasks from"
                    )
                ),
                out.paint("dim", "...")
            ));
            if self.succeeded > 0 {
                lines.push(String::new());
            }
        }
        if self.failures > 0 {
            let line = format!(
                "{LEFT_PAD}{}{SPACER}{}/{} dependent project tasks failed (see below)",
                out.paint("red", CROSS),
                self.failures,
                self.completed
            );
            lines.push(out.paint("dim", &out.paint("red", &line)));
        }
        if self.succeeded > 0 {
            let line = format!(
                "{LEFT_PAD}{}{SPACER}{}/{} dependent project tasks succeeded {}",
                out.paint("dim", TICK),
                self.succeeded,
                self.completed,
                out.paint("dim", &format!("[{} read from cache]", self.cached))
            );
            lines.push(out.paint("dim", &line));
        }
        self.move_to_footer(out);
        if lines.len() > 1 {
            let divider = divider && self.run_one_state != RunOneState::ExecutingDependentTargets;
            self.render_footer(out, lines, "gray", divider);
        } else {
            self.render_footer(out, vec![], "cyan", true);
        }
    }

    fn start_run_one_tasks(&mut self, out: &mut Out, tasks: &[usize]) {
        for &task in tasks {
            if self.is_initiating(task)
                && self.run_one_state != RunOneState::ExecutingInitiatingProjectTarget
            {
                self.run_one_state = RunOneState::ExecutingInitiatingProjectTarget;
                self.ticking = false;
                self.render_dependent_targets(out, false);
                if self.not_from_initiating() > 0 {
                    out.newline(false);
                    out.write(
                        &format!(
                            "{LEFT_PAD}{} --verbose {}{EOL}",
                            out.paint("dim", "Hint: you can run the command with"),
                            out.paint("dim", "to see the full dependent project outputs")
                        ),
                        false,
                    );
                    out.newline(false);
                    out.separator("gray", self.options.columns);
                    out.newline(false);
                }
            }
        }
    }

    fn end_run_one(&mut self, out: &mut Out) {
        let time = self.time_taken();
        let total = self.total();
        self.run_one_state = RunOneState::Completed;
        let time = out.paint("dim", &format!(" ({time})"));
        if self.succeeded == total {
            let text = out.paint(
                "green",
                &format!("Successfully ran {}", self.options.targets),
            );
            let mut lines = vec![out.nx_prefix("green", &format!("{text}{time}"))];
            lines.extend(self.override_rows(out, "green"));
            lines.extend(self.cached_rows(out));
            self.render_footer(out, lines, "green", true);
            return;
        }
        let bold = |text: &str| out.paint("bold", text);
        let initiating = self.options.initiating_project.as_deref().unwrap_or("");
        let mut text = format!(
            "Ran target {} for project {}",
            bold(&self.options.target_name),
            bold(initiating)
        );
        if total > 1 {
            text.push_str(&format!(
                " and {} task(s) they depend on",
                bold(&(total - 1).to_string())
            ));
        }
        let text = out.paint("red", &text);
        let mut lines = vec![out.nx_prefix("red", &format!("{text}{time}"))];
        lines.extend(self.override_rows(out, "red"));
        lines.extend([
            String::new(),
            format!(
                "{LEFT_PAD}{}{SPACER}{}/{total} failed",
                out.paint("red", CROSS),
                self.failures
            ),
            format!(
                "{LEFT_PAD}{}{SPACER}{}/{total} succeeded {}",
                out.paint("dim", TICK),
                self.succeeded,
                out.paint("dim", &format!("[{} read from cache]", self.cached))
            ),
        ]);
        if self.stops > 0 {
            lines.push(format!(
                "{LEFT_PAD}{}{SPACER}{}/{total} were in progress",
                out.paint("red", ELLIPSIS),
                self.stops
            ));
        }
        let not_run = total.saturating_sub(self.completed);
        if not_run > 0 {
            lines.push(if self.stopped_by_signal {
                format!(
                    "{LEFT_PAD}{}{SPACER}{not_run}/{total} had not started",
                    out.paint("red", ELLIPSIS)
                )
            } else {
                format!(
                    "{LEFT_PAD}{}{SPACER}{not_run}/{total} skipped",
                    out.paint("yellow", NEXT_TRACK)
                )
            });
        }
        lines.extend(self.view_logs(out, self.failures));
        self.render_footer(out, lines, "red", true);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prints_times_as_pretty_time_does() {
        assert_eq!(pretty_time(Duration::from_millis(1500)), "2s");
        assert_eq!(pretty_time(Duration::from_millis(999)), "999ms");
        assert_eq!(pretty_time(Duration::from_secs(90)), "2m");
        assert_eq!(pretty_time(Duration::from_nanos(1500)), "2\u{3bc}s");
        assert_eq!(pretty_time(Duration::ZERO), "");
    }

    #[test]
    fn leaves_no_gap_under_run_one_s_dependency_lines() {
        let output = NativeDynamicOutput::new(NativeDynamicOutputOptions {
            run_one: true,
            tasks: vec![NativeDynamicTask {
                id: "b:t".into(),
                project: "b".into(),
            }],
            initiating_project: Some("a".into()),
            target_name: "t".into(),
            targets: String::new(),
            project_count: 0,
            override_lines: vec![],
            verbose: false,
            parallel: None,
            view_logs: false,
            grouping: false,
            colors: false,
            columns: None,
        });
        let mut state = output.lock();
        let mut out = Out::new(false);
        state.render_dependent_targets(&mut out, false);
        // renderLines(['', waiting], 'cyan', false)
        assert_eq!(state.footer_lines, 2);
    }
}
