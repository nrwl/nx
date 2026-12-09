//! Nx's terminal output under the native orchestrator, formatted as JS's
//! `output` formats it, for `crate::native::terminal` to write

use crate::native::terminal::{EOL, OpenFile, Piece};

use super::core::output_style::paint;
use super::host::TaskStatus;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum LogLevel {
    Info,
    Warning,
    Error,
}

/// Text for the terminal, by what it is
pub enum Entry<'a> {
    /// `writeTaskOutputChunk`: a task's streamed output
    TaskOutput { chunk: &'a str, stderr: bool },
    /// `noteExternalWrite`: output written past this queue
    External { chunk: &'a str },
    /// `output.warn`
    Warn {
        title: &'a str,
        body_lines: &'a [String],
    },
    /// `console.log`, `console.error` or `logger.warn`
    Log { message: &'a str, level: LogLevel },
    /// `output.error`, for a task its own ancestors already invoked
    InvocationLoop {
        chain: &'a [String],
        task_id: &'a str,
        project: &'a str,
        target: &'a str,
    },
    /// `logBatchStart`: its one task's command, or how many it runs
    BatchStart {
        executor: &'a str,
        count: usize,
        command: &'a str,
    },
    /// `logBatchGroup`, then a line for each task pointing at it
    BatchFold {
        batch_id: &'a str,
        label: &'a str,
        worst: TaskStatus,
        grouping: bool,
        /// The worker's log, opened, or why it could not be
        log: Option<Result<OpenFile, String>>,
        trailer: Option<&'a str>,
        /// Each task's command and status
        redirects: &'a [(String, TaskStatus)],
    },
}

/// The pieces `entry` writes, as JS writes them
pub fn render(entry: Entry, colors: bool) -> Vec<Piece> {
    let text = |text: String, stderr: bool| Piece::Text {
        text: text.into_bytes(),
        stderr,
    };
    match entry {
        Entry::TaskOutput { chunk, stderr } => vec![text(chunk.to_string(), stderr)],
        Entry::External { chunk } => vec![Piece::External {
            ends_line: chunk.ends_with('\n'),
        }],
        Entry::Warn { title, body_lines } => {
            let mut out = Out::new(colors);
            out.warn(title, Some(body_lines));
            out.pieces
        }
        Entry::Log { message, level } => vec![match level {
            LogLevel::Info => text(format!("{message}\n"), false),
            LogLevel::Error => text(format!("{message}\n"), true),
            LogLevel::Warning => {
                let yellow = paint("yellow", message, colors);
                text(format!("{}\n", paint("bold", &yellow, colors)), true)
            }
        }],
        Entry::InvocationLoop {
            chain,
            task_id,
            project,
            target,
        } => {
            let body = [
                "Nx detected a recursive loop of task invocations:".to_string(),
                String::new(),
                format!("  {} -> {task_id}", chain.join(" -> ")),
                String::new(),
                format!(
                    "Task \"{task_id}\" was already invoked by a parent Nx process in this chain."
                ),
                format!(
                    "This typically happens when a task's command (e.g., \"nx {target} {project}\")"
                ),
                "triggers a chain of tasks that eventually re-invokes itself.".to_string(),
                String::new(),
                "To fix this, review the command configuration for the tasks in the chain above."
                    .to_string(),
            ];
            let mut out = Out::new(colors);
            out.error("Recursive task invocation detected", Some(&body));
            out.pieces
        }
        Entry::BatchStart {
            executor,
            count,
            command,
        } => {
            let mut out = Out::new(colors);
            if count > 1 {
                let bold = |text: &str| out.paint("bold", text);
                let line = format!(
                    "Running {} {} with {}",
                    bold(&count.to_string()),
                    bold("tasks"),
                    bold(executor)
                );
                out.single_line(&line);
            } else {
                out.command_output_of(command, None, "", false);
            }
            out.pieces
        }
        Entry::BatchFold {
            batch_id,
            label,
            worst,
            grouping,
            log,
            trailer,
            redirects,
        } => {
            let mut out = Out::new(colors);
            let mut header = format!("{}{}", out.paint("dim", "> "), out.paint("bold", label));
            if grouping {
                header = format!("::group::{} {header}", status_icon(worst));
            }
            out.newline(false);
            out.write(&header, false);
            out.newline(false);
            out.newline(false);
            let failed = match log {
                Some(Err(e)) => Some(e),
                Some(Ok(file)) => {
                    out.pieces.push(Piece::File(file));
                    None
                }
                None => None,
            };
            if let (None, Some(trailer)) = (&failed, trailer) {
                out.fresh_line();
                out.write(&format!("{trailer}{EOL}"), false);
            }
            out.fresh_line();
            if grouping {
                out.write(&format!("::endgroup::{EOL}"), false);
            }
            match failed {
                Some(e) => out.warn(
                    &format!("Could not render output for batch {batch_id}"),
                    Some(&[e]),
                ),
                None => {
                    let note = format!("(output in \"{label}\" above)");
                    for (command, status) in redirects {
                        out.command_redirect(command, *status, &note);
                    }
                }
            }
            out.pieces
        }
    }
}

/// `output`'s writers, collecting what they write
pub struct Out {
    pub pieces: Vec<Piece>,
    pub colors: bool,
}

impl Out {
    pub fn new(colors: bool) -> Self {
        Out {
            pieces: vec![],
            colors,
        }
    }

    pub fn paint(&self, name: &str, text: &str) -> String {
        paint(name, text, self.colors)
    }

    pub fn write(&mut self, text: &str, stderr: bool) {
        if text.is_empty() {
            return;
        }
        if let Some(Piece::Text {
            text: last,
            stderr: same,
        }) = self.pieces.last_mut()
            && *same == stderr
        {
            last.extend_from_slice(text.as_bytes());
            return;
        }
        self.pieces.push(Piece::Text {
            text: text.as_bytes().to_vec(),
            stderr,
        });
    }

    /// `addNewline`
    pub fn newline(&mut self, stderr: bool) {
        self.write(EOL, stderr);
    }

    /// `ensureLineStart`
    pub fn fresh_line(&mut self) {
        self.pieces.push(Piece::FreshLine);
    }

    /// `writeOutputTitle`, then `writeOptionalOutputBody`, between newlines:
    /// a body, even an empty one, opens with a blank line
    fn titled(&mut self, color: &str, title: &str, body: Option<&[String]>, stderr: bool) {
        let line = self.nx_prefix(color, title);
        self.newline(stderr);
        self.write(&format!("{line}{EOL}"), stderr);
        if let Some(body) = body {
            self.newline(stderr);
            for line in body {
                self.write(&format!("{line}{EOL}"), stderr);
            }
        }
        self.newline(stderr);
    }

    /// `applyNxPrefix`
    pub fn nx_prefix(&self, color: &str, text: &str) -> String {
        let name = self.paint(color, " NX ");
        format!(
            "{}  {text}",
            self.paint("inverse", &self.paint("bold", &name))
        )
    }

    /// `overwriteLine`, with readline's escapes
    pub fn overwrite(&mut self, line: &str) {
        self.write(&format!("\x1b[1G{line}\x1b[0K\n\x1b[1G"), false);
    }

    /// `separator`'s line alone, as `getVerticalSeparator` draws it
    pub fn separator_line(&self, color: &str, columns: Option<u32>) -> String {
        let width = columns.unwrap_or(0).saturating_sub(1) as usize;
        self.paint("dim", &self.paint(color, &"\u{2014}".repeat(width)))
    }

    /// `output.log` with the title in cyan
    pub fn log(&mut self, title: &str, body: Option<&[String]>) {
        let title = self.paint("cyan", title);
        self.titled("cyan", &title, body, false);
    }

    pub fn success(&mut self, title: &str, body: Option<&[String]>) {
        let title = self.paint("green", title);
        self.titled("green", &title, body, false);
    }

    pub fn warn(&mut self, title: &str, body: Option<&[String]>) {
        let title = self.paint("yellow", title);
        self.titled("yellow", &title, body, true);
    }

    pub fn error(&mut self, title: &str, body: Option<&[String]>) {
        let title = self.paint("red", title);
        self.titled("red", &title, body, true);
    }

    /// `logSingleLine`
    pub fn single_line(&mut self, message: &str) {
        self.titled("gray", message, None, false);
    }

    /// `addVerticalSeparatorWithoutNewLines`, as wide as `columns` less one
    pub fn separator(&mut self, color: &str, columns: Option<u32>) {
        let line = self.separator_line(color, columns);
        self.write(&format!("{line}{EOL}"), false);
    }

    /// `formatCommand`
    pub fn command_of(&self, id: &str) -> String {
        format!("{} {id}", self.paint("dim", "nx run"))
    }

    /// `formatCommand` of `normalizeMessage`
    fn command(&self, message: &str) -> String {
        let id = message
            .strip_prefix("nx run ")
            .or_else(|| message.strip_prefix("run "))
            .unwrap_or(message);
        self.command_of(id)
    }

    /// `addTaskStatus`
    fn with_status(&self, status: Option<TaskStatus>, command: String) -> String {
        let Some(status) = status else {
            return command;
        };
        let note = match status {
            TaskStatus::LocalCache => "[local cache]",
            TaskStatus::RemoteCache => "[remote cache]",
            TaskStatus::LocalCacheKeptExisting => "[existing outputs match the cache, left as is]",
            _ => return command,
        };
        format!("{command}  {}", self.paint("dim", note))
    }

    /// `logCommandOutput`
    pub fn command_output(
        &mut self,
        message: &str,
        status: TaskStatus,
        output: &str,
        grouping: bool,
    ) {
        self.command_output_of(message, Some(status), output, grouping);
    }

    /// `logCommandOutput`, for a task that may have no status yet
    pub fn command_output_of(
        &mut self,
        message: &str,
        status: Option<TaskStatus>,
        output: &str,
        grouping: bool,
    ) {
        let command = format!("{}{}", self.paint("dim", "> "), self.command(message));
        let mut command = self.with_status(status, command);
        if grouping {
            let icon = status.map_or("", status_icon);
            command = format!("::group::{icon} {command}");
        }
        self.newline(false);
        self.write(&command, false);
        self.newline(false);
        self.newline(false);
        self.write(output, false);
        if grouping {
            self.fresh_line();
            self.write(&format!("::endgroup::{EOL}"), false);
        }
    }

    /// `logCommandRedirect`
    fn command_redirect(&mut self, message: &str, status: TaskStatus, note: &str) {
        self.fresh_line();
        let icon = match status {
            TaskStatus::Stopped => self.paint("cyan", SQUARE_SMALL_FILLED),
            TaskStatus::Failure => self.paint("red", CROSS),
            _ => self.paint("green", TICK),
        };
        let command = self.command(message);
        let note = self.paint("dim", note);
        self.write(&format!("{icon}  {command}  {note}{EOL}"), false);
    }

    /// `logCommandSummary`
    pub fn command_summary(&mut self, message: &str, status: TaskStatus) {
        self.fresh_line();
        let icon = self.paint("green", TICK);
        let command = self.with_status(Some(status), self.command(message));
        self.write(&format!("{icon}  {command}{EOL}"), false);
    }
}

pub(super) const LEFT_PAD: &str = "   ";
pub(super) const SPACER: &str = "  ";
pub(super) const EXTENDED_LEFT_PAD: &str = "      ";
// figures, which draws some plainer on Windows
pub(super) const TICK: &str = if cfg!(windows) {
    "\u{221a}"
} else {
    "\u{2714}"
};
pub(super) const CROSS: &str = if cfg!(windows) { "\u{d7}" } else { "\u{2716}" };
const SQUARE_SMALL_FILLED: &str = if cfg!(windows) {
    "\u{25a0}"
} else {
    "\u{25fc}"
};
pub(super) const ELLIPSIS: &str = if cfg!(windows) { "..." } else { "\u{2026}" };
pub(super) const NEXT_TRACK: &str = "\u{23ed}";
pub(super) const FAILED_TO_PRINT: usize = 5;

pub(super) fn parse_status(status: &str) -> Option<TaskStatus> {
    serde_json::from_value(serde_json::Value::String(status.into())).ok()
}

pub(super) fn override_rows(out: &Out, override_lines: &[String], color: &str) -> Vec<String> {
    if override_lines.is_empty() {
        return vec![];
    }
    let dim = |text: &str| out.paint("dim", &out.paint(color, text));
    let mut rows = vec![
        String::new(),
        format!("{EXTENDED_LEFT_PAD}{}", dim("With additional flags:")),
    ];
    rows.extend(override_lines.iter().map(|line| dim(line)));
    rows
}

pub(super) fn view_logs(out: &Out, failed: usize, enabled: bool) -> Vec<String> {
    if failed >= 2 && enabled {
        let hint = " Hint: Try \"nx view-logs\" to get structured, searchable errors logs in your browser.";
        vec![String::new(), out.paint("dim", hint)]
    } else {
        vec![]
    }
}

/// `getStatusIcon`
fn status_icon(status: TaskStatus) -> &'static str {
    match status {
        TaskStatus::Success => "\u{2705}",
        TaskStatus::Failure => "\u{274c}",
        TaskStatus::Stopped => "\u{23f9}\u{fe0f}",
        TaskStatus::Skipped | TaskStatus::LocalCacheKeptExisting => "\u{23e9}",
        TaskStatus::LocalCache | TaskStatus::RemoteCache => "\u{1f501}",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::native::terminal::Lines;

    fn text(entry: Entry, colors: bool) -> (String, bool) {
        match render(entry, colors).pop() {
            Some(Piece::Text { text, stderr }) => (String::from_utf8(text).unwrap(), stderr),
            piece => panic!("{piece:?}"),
        }
    }

    // Expectations are what `output` and `logger` write with picocolors on
    #[test]
    fn formats_as_output_does() {
        let body = ["a".to_string(), String::new()];
        let warn = Entry::Warn {
            title: "careful",
            body_lines: &body,
        };
        assert_eq!(
            text(warn, true),
            (
                format!(
                    "{EOL}\x1b[7m\x1b[1m\x1b[33m NX \x1b[39m\x1b[22m\x1b[27m  \x1b[33mcareful\x1b[39m{EOL}{EOL}a{EOL}{EOL}{EOL}"
                ),
                true
            )
        );
        let bare = Entry::Warn {
            title: "t",
            body_lines: &[],
        };
        assert_eq!(text(bare, false).0, format!("{EOL} NX   t{EOL}{EOL}{EOL}"));
        let warning = Entry::Log {
            message: "w",
            level: LogLevel::Warning,
        };
        assert_eq!(
            text(warning, true),
            ("\x1b[1m\x1b[33mw\x1b[39m\x1b[22m\n".into(), true)
        );
        let info = Entry::Log {
            message: "a%%b",
            level: LogLevel::Info,
        };
        assert_eq!(text(info, true), ("a%%b\n".into(), false));
    }

    /// What `entry` writes, both streams in order, with files copied
    fn written(entry: Entry) -> String {
        use std::io::Read;
        let mut lines = Lines::default();
        let mut out = String::new();
        for piece in render(entry, false) {
            let piece = match piece {
                Piece::File(OpenFile(mut file)) => {
                    let mut text = vec![];
                    file.read_to_end(&mut text).unwrap();
                    Piece::Text {
                        text,
                        stderr: false,
                    }
                }
                piece => piece,
            };
            if let Some((text, _)) = lines.resolve(piece) {
                out.push_str(&String::from_utf8(text).unwrap());
            }
        }
        out
    }

    #[test]
    fn a_batch_start_logs_as_log_batch_start_does() {
        let many = Entry::BatchStart {
            executor: "@nx/jest:jest",
            count: 2,
            command: "",
        };
        assert_eq!(
            written(many),
            format!("{EOL} NX   Running 2 tasks with @nx/jest:jest{EOL}{EOL}")
        );
        let one = Entry::BatchStart {
            executor: "@nx/jest:jest",
            count: 1,
            command: "run a:test",
        };
        assert_eq!(written(one), format!("{EOL}> nx run a:test{EOL}{EOL}"));
    }

    #[test]
    fn a_batch_fold_writes_as_log_batch_group_and_log_command_redirect_do() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("exec.log");
        std::fs::write(&path, "log\n").unwrap();
        let redirects = [
            ("run a:t".to_string(), TaskStatus::Failure),
            ("run b:t".to_string(), TaskStatus::Stopped),
        ];
        let fold = |log| Entry::BatchFold {
            batch_id: "exec 1",
            label: "batch exec 1",
            worst: TaskStatus::Failure,
            grouping: true,
            log,
            trailer: Some("boom"),
            redirects: &redirects,
        };
        let note = "(output in \"batch exec 1\" above)";
        let opened = Some(Ok(OpenFile(std::fs::File::open(&path).unwrap())));
        assert_eq!(
            written(fold(opened)),
            format!(
                "{EOL}::group::\u{274c} > batch exec 1{EOL}{EOL}log\nboom{EOL}::endgroup::{EOL}{CROSS}  nx run a:t  {note}{EOL}{SQUARE_SMALL_FILLED}  nx run b:t  {note}{EOL}"
            )
        );
        let failed = written(fold(Some(Err("gone".into()))));
        assert!(
            failed.starts_with(&format!(
                "{EOL}::group::\u{274c} > batch exec 1{EOL}{EOL}::endgroup::{EOL}{EOL} NX   Could not render output for batch exec 1{EOL}{EOL}gone{EOL}"
            )),
            "{failed:?}"
        );
    }
}
