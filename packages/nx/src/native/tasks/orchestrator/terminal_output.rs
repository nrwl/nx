//! The static terminal life cycles: run-one's, run-many's, summary's and the
//! programmatic runner's. JS's `RustTerminalOutputLifeCycle` calls them, in its
//! place in the composite, and they write through the terminal queue.

use std::collections::HashMap;

use napi_derive::napi;

use super::host::TaskStatus;
use super::terminal::{self, Out};

#[napi(object)]
#[cfg_attr(test, derive(serde::Deserialize), serde(rename_all = "camelCase"))]
pub struct NativeTerminalTask {
    pub id: String,
    pub project: String,
    pub continuous: bool,
    /// `getPrintableCommandArgsForTask(task).join(' ')`
    pub command: String,
    /// `getUnparsedOverrideArgs(task).join(' ')`
    pub overrides: String,
}

#[napi(object)]
#[cfg_attr(test, derive(serde::Deserialize), serde(rename_all = "camelCase"))]
pub struct NativeTerminalOutputOptions {
    /// `runOne`, `runMany`, `summary` or `invokeRunner`
    pub style: String,
    pub tasks: Vec<NativeTerminalTask>,
    pub project_names: Vec<String>,
    pub initiating_project: Option<String>,
    /// run-many's `With additional flags:` lines, formatted
    pub override_lines: Vec<String>,
    /// `printsFullTaskOutput(args)`
    pub prints_full_output: bool,
    /// `isLogGroupingEnabled()`
    pub grouping: bool,
    pub colors: bool,
}

#[napi(object)]
#[cfg_attr(test, derive(serde::Deserialize), serde(rename_all = "camelCase"))]
pub struct NativeTerminalResult {
    pub task_id: String,
    pub status: String,
    pub has_output: bool,
    /// `terminalOutputPathForHash(task.hash)`, for a task with a hash
    pub log_path: Option<String>,
}

#[derive(Clone, Copy, PartialEq)]
enum Style {
    RunOne,
    RunMany,
    Summary,
    InvokeRunner,
}

struct Ended {
    task: usize,
    has_output: bool,
    log_path: Option<String>,
}

#[napi]
pub struct NativeTerminalOutput {
    style: Style,
    tasks: Vec<NativeTerminalTask>,
    index: HashMap<String, usize>,
    project_names: Vec<String>,
    initiating_project: Option<String>,
    override_lines: Vec<String>,
    prints_full_output: bool,
    grouping: bool,
    colors: bool,
    completed: Vec<bool>,
    failed: Vec<Ended>,
    stopped: Vec<Ended>,
    cached: Vec<usize>,
    succeeded: usize,
    collapsed: usize,
    stopped_with_output: usize,
    cloud_link: Option<(String, String)>,
    batch_logs: Vec<(String, String)>,
}

fn parse_status(status: &str) -> Option<TaskStatus> {
    serde_json::from_value(serde_json::Value::String(status.into())).ok()
}

fn plural(count: usize, one: &str, many: &str) -> String {
    format!("{count} {}", if count == 1 { one } else { many })
}

#[napi]
impl NativeTerminalOutput {
    #[napi(constructor)]
    pub fn new(options: NativeTerminalOutputOptions) -> napi::Result<Self> {
        let style = match options.style.as_str() {
            "runOne" => Style::RunOne,
            "runMany" => Style::RunMany,
            "summary" => Style::Summary,
            "invokeRunner" => Style::InvokeRunner,
            other => {
                return Err(napi::Error::from_reason(format!(
                    "Unknown terminal output style: {other}"
                )));
            }
        };
        let index = options
            .tasks
            .iter()
            .enumerate()
            .map(|(i, t)| (t.id.clone(), i))
            .collect();
        Ok(Self {
            style,
            completed: vec![false; options.tasks.len()],
            tasks: options.tasks,
            index,
            project_names: options.project_names,
            initiating_project: options.initiating_project,
            override_lines: options.override_lines,
            prints_full_output: options.prints_full_output,
            grouping: options.grouping,
            colors: options.colors,
            failed: vec![],
            stopped: vec![],
            cached: vec![],
            succeeded: 0,
            collapsed: 0,
            stopped_with_output: 0,
            cloud_link: None,
            batch_logs: vec![],
        })
    }

    /// `targets` is `formatTargetsAndProjects`' text, when there are tasks
    #[napi]
    pub fn start_command(&self, targets: Option<String>, columns: Option<u32>) {
        let mut out = Out::new(self.colors);
        self.write_start(&mut out, targets.as_deref().unwrap_or(""), columns);
        terminal::send(out.pieces);
    }

    #[napi]
    pub fn end_command(&self, targets: Option<String>, columns: Option<u32>) {
        let mut out = Out::new(self.colors);
        self.write_end(&mut out, targets.as_deref().unwrap_or(""), columns);
        terminal::send(out.pieces);
    }

    #[napi]
    pub fn end_tasks(&mut self, results: Vec<NativeTerminalResult>) {
        for r in results {
            let Some(&task) = self.index.get(&r.task_id) else {
                continue;
            };
            self.completed[task] = true;
            let ended = Ended {
                task,
                has_output: r.has_output,
                log_path: r.log_path,
            };
            match parse_status(&r.status) {
                Some(TaskStatus::Failure) => self.failed.push(ended),
                Some(TaskStatus::Stopped) => {
                    if ended.has_output {
                        self.stopped_with_output += 1;
                    }
                    self.stopped.push(ended);
                }
                Some(
                    TaskStatus::LocalCache
                    | TaskStatus::LocalCacheKeptExisting
                    | TaskStatus::RemoteCache,
                ) => {
                    self.cached.push(task);
                    self.succeeded += 1;
                }
                _ => self.succeeded += 1,
            }
        }
    }

    #[napi]
    pub fn print_task_terminal_output(&mut self, task_id: String, status: String, output: String) {
        let (Some(&task), Some(status)) = (self.index.get(&task_id), parse_status(&status)) else {
            return;
        };
        let mut out = Out::new(self.colors);
        self.write_task(&mut out, task, status, &output);
        terminal::send(out.pieces);
    }

    #[napi]
    pub fn set_cloud_link(&mut self, label: String, url: String) {
        self.cloud_link = Some((label, url));
    }

    #[napi]
    pub fn batch_output_available(&mut self, batch_id: String, path: String) {
        self.batch_logs.push((batch_id, path));
    }
}

impl NativeTerminalOutput {
    fn dash(&self, out: &Out, text: &str) -> String {
        format!("{} {text}", out.paint("dim", "-"))
    }

    fn write_task(&mut self, out: &mut Out, task: usize, status: TaskStatus, output: &str) {
        let NativeTerminalTask {
            command, project, ..
        } = &self.tasks[task];
        match self.style {
            Style::Summary => {}
            Style::InvokeRunner => out.command_output(command, status, output, self.grouping),
            Style::RunOne | Style::RunMany => {
                let initiating = self.style == Style::RunOne
                    && self.initiating_project.as_deref() == Some(project.as_str());
                if self.prints_full_output || status == TaskStatus::Failure || initiating {
                    out.command_output(command, status, output, self.grouping);
                } else if !matches!(status, TaskStatus::Skipped | TaskStatus::Stopped) {
                    self.collapsed += 1;
                    out.command_summary(command, status);
                }
            }
        }
    }

    fn write_start(&self, out: &mut Out, targets: &str, columns: Option<u32>) {
        match self.style {
            Style::Summary => {}
            Style::InvokeRunner => {
                let body: Vec<String> = self.tasks.iter().map(task_line).collect();
                out.log(&format!("Running {} tasks:", self.tasks.len()), Some(&body));
                out.separator("cyan", columns);
            }
            Style::RunOne => {
                if self.tasks.len() > 1 {
                    out.log(&format!("Running {targets}:"), None);
                    out.separator("cyan", columns);
                }
            }
            Style::RunMany => {
                if self.tasks.is_empty() {
                    return;
                }
                if self.project_names.is_empty() {
                    out.single_line(&format!("No projects with {targets} were run"));
                    return;
                }
                let mut body: Vec<String> = self
                    .project_names
                    .iter()
                    .map(|p| self.dash(out, p))
                    .collect();
                if !self.override_lines.is_empty() {
                    body.push(String::new());
                    body.push(out.paint("dim", "With additional flags:"));
                    body.extend(self.override_lines.iter().cloned());
                }
                out.log(&format!("Running {targets}:"), Some(&body));
                out.separator("cyan", columns);
            }
        }
    }

    fn write_end(&self, out: &mut Out, targets: &str, columns: Option<u32>) {
        match self.style {
            Style::Summary => self.write_summary(out),
            Style::InvokeRunner => self.write_invoke_runner_end(out, columns),
            Style::RunOne | Style::RunMany => self.write_static_end(out, targets, columns),
        }
    }

    fn skipped(&self) -> impl Iterator<Item = usize> + '_ {
        (0..self.tasks.len()).filter(|&i| !self.completed[i])
    }

    fn incomplete(&self) -> bool {
        !self.failed.is_empty()
            || !self.stopped.is_empty()
            || self.skipped().any(|i| !self.tasks[i].continuous)
    }

    fn write_static_end(&self, out: &mut Out, targets: &str, columns: Option<u32>) {
        out.newline(false);
        if self.style == Style::RunMany && self.tasks.is_empty() {
            out.single_line("No tasks were run");
            return;
        }
        let run_one = self.style == Style::RunOne;
        if !self.incomplete() {
            out.separator("green", columns);
            let mut body = vec![];
            if !self.cached.is_empty() {
                body.push(out.paint(
                    "dim",
                    &format!(
                        "Nx read the output from the cache instead of running the command for {} out of {} tasks.",
                        self.cached.len(),
                        self.tasks.len()
                    ),
                ));
            }
            body.extend(self.not_run_summary(out));
            body.extend(self.hidden_output_hint(out));
            out.success(&format!("Successfully ran {targets}"), Some(&body));
            return;
        }
        out.separator("red", columns);
        let mut body = vec![];
        let skipped: Vec<usize> = self.skipped().collect();
        if !skipped.is_empty() {
            body.push(out.paint(
                "dim",
                "Tasks not run because their dependencies failed, --nx-bail=true, or their batch ended before reaching them:",
            ));
            body.push(String::new());
            body.extend(skipped.iter().map(|&i| self.dash(out, &self.tasks[i].id)));
            body.push(String::new());
        }
        if !self.stopped.is_empty() {
            body.push(out.paint("dim", "Tasks stopped before they finished:"));
            body.push(String::new());
            body.extend(
                self.stopped
                    .iter()
                    .map(|e| self.dash(out, &self.tasks[e.task].id)),
            );
            body.push(String::new());
        }
        if !self.failed.is_empty() {
            body.push(out.paint("dim", "Failed tasks:"));
            body.push(String::new());
            body.extend(
                self.failed
                    .iter()
                    .map(|e| self.dash(out, &self.tasks[e.task].id)),
            );
            if run_one {
                body.push(String::new());
            }
        }
        body.extend(self.hidden_output_hint(out));
        if run_one {
            body.push(format!(
                "{} --verbose {}",
                out.paint("dim", "Hint: run the command with"),
                out.paint("dim", "for more details.")
            ));
        }
        let title = if self.failed.is_empty() {
            format!("Running {targets} did not complete")
        } else {
            format!("Running {targets} failed")
        };
        out.error(&title, Some(&body));
    }

    fn hidden_output_hint(&self, out: &Out) -> Vec<String> {
        let mut withheld = vec![];
        if self.collapsed > 0 {
            withheld.push(plural(
                self.collapsed,
                "successful task",
                "successful tasks",
            ));
        }
        if self.stopped_with_output > 0 {
            withheld.push(plural(
                self.stopped_with_output,
                "stopped task",
                "stopped tasks",
            ));
        }
        if self.prints_full_output || withheld.is_empty() {
            return vec![];
        }
        let total = self.collapsed + self.stopped_with_output;
        let was = if total == 1 && withheld.len() == 1 {
            "was"
        } else {
            "were"
        };
        vec![
            String::new(),
            format!(
                "{} --verbose {} --output-style=static {}",
                out.paint(
                    "dim",
                    &format!(
                        "Output of {} {was} not shown. Run with",
                        withheld.join(" and ")
                    )
                ),
                out.paint("dim", "or"),
                out.paint("dim", "to see it.")
            ),
        ]
    }

    fn not_run_summary(&self, out: &Out) -> Vec<String> {
        let skipped: Vec<usize> = self.skipped().collect();
        let mut counts = vec![];
        if !skipped.is_empty() {
            counts.push(format!("{} skipped", skipped.len()));
        }
        if !self.stopped.is_empty() {
            counts.push(format!("{} stopped", self.stopped.len()));
        }
        if counts.is_empty() {
            return vec![];
        }
        let mut lines = vec![out.paint("dim", &counts.join(", "))];
        if self.prints_full_output {
            lines.push(String::new());
            let ids = skipped
                .into_iter()
                .chain(self.stopped.iter().map(|e| e.task));
            lines.extend(ids.map(|i| self.dash(out, &self.tasks[i].id)));
        }
        lines
    }

    fn write_summary(&self, out: &mut Out) {
        let skipped = self.skipped().count();
        let mut body = vec![];
        let log = |out: &Out, path: &str| out.paint("dim", &format!("  full log: {path}"));
        for e in &self.failed {
            body.push(String::new());
            body.push(format!(
                "{} {}",
                out.paint("red", "\u{2716}"),
                out.command_of(&self.tasks[e.task].id)
            ));
            if let (true, Some(path)) = (e.has_output, &e.log_path) {
                body.push(log(out, path));
            }
        }
        if !self.stopped.is_empty() {
            body.push(String::new());
            body.push(out.paint("dim", "Stopped before finishing:"));
            for e in &self.stopped {
                body.push(self.dash(out, &self.tasks[e.task].id));
                if let (true, Some(path)) = (e.has_output, &e.log_path) {
                    body.push(log(out, path));
                }
            }
        }
        if !self.batch_logs.is_empty() {
            body.push(String::new());
            body.push(out.paint("dim", "Batch worker logs:"));
            for (id, path) in &self.batch_logs {
                let text = out.paint("dim", &format!("{id}: {path}"));
                body.push(self.dash(out, &text));
            }
        }
        if let Some((label, url)) = &self.cloud_link {
            body.push(String::new());
            body.push(format!("{label} {url}"));
        }
        body.push(String::new());
        body.push(out.paint("dim", "Re-run with --output-style=static to inline logs."));

        let mut parts = vec![format!("{} succeeded", self.succeeded)];
        if !self.cached.is_empty() {
            parts.push(format!("{} cached", self.cached.len()));
        }
        if !self.failed.is_empty() {
            parts.push(format!("{} failed", self.failed.len()));
        }
        if !self.stopped.is_empty() {
            parts.push(format!("{} stopped", self.stopped.len()));
        }
        if skipped > 0 {
            parts.push(format!("{skipped} skipped"));
        }
        let title = format!(
            "{}: {}",
            plural(self.tasks.len(), "task", "tasks"),
            parts.join(", ")
        );
        if self.incomplete() {
            out.error(&title, Some(&body));
        } else {
            out.success(&title, Some(&body));
        }
    }

    fn write_invoke_runner_end(&self, out: &mut Out, columns: Option<u32>) {
        out.newline(false);
        let failed: Vec<usize> = self.failed.iter().map(|e| e.task).collect();
        let body: Vec<String> = self
            .tasks
            .iter()
            .enumerate()
            .map(|(i, t)| {
                let cached = if self.cached.contains(&i) {
                    "CACHED"
                } else {
                    ""
                };
                let failed = if failed.contains(&i) { "FAILED" } else { "" };
                format!("{} {cached} {failed}", task_line(t))
            })
            .collect();
        let count = self.tasks.len();
        if failed.is_empty() {
            out.separator("green", columns);
            out.success(&format!("Successfully ran {count} tasks:"), Some(&body));
        } else {
            out.separator("red", columns);
            out.error(&format!("Ran {count} tasks:"), Some(&body));
        }
    }
}

/// The programmatic runner's `- Task <id> Overrides: …` line
fn task_line(task: &NativeTerminalTask) -> String {
    let overrides = if task.overrides.is_empty() {
        String::new()
    } else {
        format!("Overrides: {}", task.overrides)
    };
    format!("- Task {} {overrides}", task.id)
}

#[cfg(test)]
mod tests {
    use super::super::terminal::{EOL, Piece};
    use super::*;

    fn output(style: &str, ids: &[&str]) -> NativeTerminalOutput {
        NativeTerminalOutput::new(NativeTerminalOutputOptions {
            style: style.into(),
            tasks: ids
                .iter()
                .map(|id| NativeTerminalTask {
                    id: id.to_string(),
                    project: id.split(':').next().unwrap().to_string(),
                    continuous: false,
                    command: format!("run {id}"),
                    overrides: if *id == "a:t" {
                        "--x=1".into()
                    } else {
                        String::new()
                    },
                })
                .collect(),
            project_names: vec!["a".into(), "b".into()],
            initiating_project: None,
            override_lines: vec![],
            prints_full_output: false,
            grouping: false,
            colors: false,
        })
        .unwrap()
    }

    fn ended(output: &mut NativeTerminalOutput, results: &[(&str, &str)]) {
        output.end_tasks(
            results
                .iter()
                .map(|(id, status)| NativeTerminalResult {
                    task_id: id.to_string(),
                    status: status.to_string(),
                    has_output: true,
                    log_path: None,
                })
                .collect(),
        );
    }

    fn text(out: Out) -> String {
        out.pieces
            .into_iter()
            .map(|piece| match piece {
                Piece::Text { text, .. } => String::from_utf8(text).unwrap(),
                Piece::FreshLine => "<fresh>".into(),
                piece => panic!("{piece:?}"),
            })
            .collect::<String>()
            .replace(EOL, "\n")
    }

    #[test]
    fn lists_the_programmatic_runner_s_tasks_as_its_life_cycle_does() {
        let mut runner = output("invokeRunner", &["a:t", "b:t"]);
        let mut out = Out::new(false);
        runner.write_start(&mut out, "", None);
        assert_eq!(
            text(out),
            "\n NX   Running 2 tasks:\n\n- Task a:t Overrides: --x=1\n- Task b:t \n\n\n"
        );
        ended(&mut runner, &[("a:t", "local-cache"), ("b:t", "failure")]);
        let mut out = Out::new(false);
        runner.write_end(&mut out, "", None);
        assert_eq!(
            text(out),
            "\n\n\n NX   Ran 2 tasks:\n\n- Task a:t Overrides: --x=1 CACHED \n- Task b:t   FAILED\n\n"
        );
    }

    #[test]
    fn prints_run_one_s_initiating_task_whose_project_has_a_colon() {
        let task = |id: &str, project: &str| NativeTerminalTask {
            id: id.into(),
            project: project.into(),
            continuous: false,
            command: format!("run {id}"),
            overrides: String::new(),
        };
        let mut one = NativeTerminalOutput::new(NativeTerminalOutputOptions {
            style: "runOne".into(),
            tasks: vec![
                task("@s:app:build", "@s:app"),
                task("@s:lib:build", "@s:lib"),
            ],
            project_names: vec![],
            initiating_project: Some("@s:app".into()),
            override_lines: vec![],
            prints_full_output: false,
            grouping: false,
            colors: false,
        })
        .unwrap();
        let mut out = Out::new(false);
        one.write_task(&mut out, 1, TaskStatus::Success, "hidden");
        one.write_task(&mut out, 0, TaskStatus::Success, "shown");
        assert_eq!(
            text(out),
            "<fresh>\u{2714}  nx run @s:lib:build\n\n> nx run @s:app:build\n\nshown"
        );
    }

    #[test]
    fn names_run_many_s_failed_skipped_and_collapsed_tasks() {
        let mut many = output("runMany", &["a:t", "b:t", "c:t"]);
        let mut out = Out::new(false);
        many.write_task(&mut out, 0, TaskStatus::Success, "hidden");
        many.write_task(&mut out, 1, TaskStatus::Failure, "boom");
        assert_eq!(
            text(out),
            "<fresh>\u{2714}  nx run a:t\n\n> nx run b:t\n\nboom"
        );
        ended(&mut many, &[("a:t", "success"), ("b:t", "failure")]);
        let mut out = Out::new(false);
        many.write_end(&mut out, "t for 3 projects", None);
        assert_eq!(
            text(out),
            "\n\n\n NX   Running t for 3 projects failed\n\n\
             Tasks not run because their dependencies failed, --nx-bail=true, or their batch ended before reaching them:\n\n\
             - c:t\n\nFailed tasks:\n\n- b:t\n\n\
             Output of 1 successful task was not shown. Run with --verbose or --output-style=static to see it.\n\n"
        );
    }
}
