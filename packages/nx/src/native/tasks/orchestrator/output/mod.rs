//! Nx's terminal output under the native orchestrator, formatted as JS's
//! `output` formats it, for `crate::native::terminal` to write

use colored::Colorize;
use napi_derive::napi;

use crate::native::terminal::{EOL, OpenFile, Piece};

use crate::native::tasks::task_status::TaskStatus;

#[cfg(all(test, not(windows)))]
mod corpus;
pub mod dynamic;
pub(super) mod output_style;
pub mod static_output;
pub mod tui_summary;

/// The fields of a JS `Task` the renderers read
#[napi(object)]
#[cfg_attr(test, derive(serde::Deserialize), serde(rename_all = "camelCase"))]
pub struct OutputTask {
    pub id: String,
    pub hash: Option<String>,
}

/// The fields of a JS `TaskResult` the renderers read
#[napi(object)]
#[cfg_attr(test, derive(serde::Deserialize), serde(rename_all = "camelCase"))]
pub struct OutputResult {
    pub task: OutputTask,
    pub status: String,
    pub terminal_output: Option<String>,
}

/// Text for the terminal, by what it is
pub enum Entry<'a> {
    /// `writeTaskOutputChunk`: a task's streamed output
    TaskOutput { chunk: &'a str, stderr: bool },
    /// `noteExternalWrite`: output written past this queue
    External { chunk: &'a str },
    /// `logBatchStart`: its one task's command, or how many it runs
    BatchStart {
        executor: &'a str,
        count: usize,
        command: &'a str,
    },
    /// `logBatchGroup`, then a line for each task pointing at it
    BatchFold {
        label: &'a str,
        worst: TaskStatus,
        grouping: bool,
        /// The worker's log, if it could be opened
        log: Option<OpenFile>,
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
            if let Some(file) = log {
                out.pieces.push(Piece::File(file));
            }
            if let Some(trailer) = trailer {
                out.fresh_line();
                out.write(&format!("{trailer}{EOL}"), false);
            }
            out.fresh_line();
            if grouping {
                out.write(&format!("::endgroup::{EOL}"), false);
            }
            let note = format!("(output in \"{label}\" above)");
            for (command, status) in redirects {
                out.command_redirect(command, *status, &note);
            }
            out.pieces
        }
    }
}

/// `pc[name](text)`, drawn by `colored`. With colors off, or a name picocolors
/// lacks, the text as it is
pub fn paint(name: &str, text: &str, colors: bool) -> String {
    if !colors {
        return text.to_string();
    }
    let text = text.normal();
    match name {
        "bold" => text.bold(),
        "dim" => text.dimmed(),
        "italic" => text.italic(),
        "underline" => text.underline(),
        "inverse" => text.reversed(),
        "hidden" => text.hidden(),
        "strikethrough" => text.strikethrough(),
        "black" => text.black(),
        "red" => text.red(),
        "green" => text.green(),
        "yellow" => text.yellow(),
        "blue" => text.blue(),
        "magenta" => text.magenta(),
        "cyan" => text.cyan(),
        "white" => text.white(),
        "gray" | "grey" | "blackBright" => text.bright_black(),
        "redBright" => text.bright_red(),
        "greenBright" => text.bright_green(),
        "yellowBright" => text.bright_yellow(),
        "blueBright" => text.bright_blue(),
        "magentaBright" => text.bright_magenta(),
        "cyanBright" => text.bright_cyan(),
        "whiteBright" => text.bright_white(),
        "bgBlack" => text.on_black(),
        "bgRed" => text.on_red(),
        "bgGreen" => text.on_green(),
        "bgYellow" => text.on_yellow(),
        "bgBlue" => text.on_blue(),
        "bgMagenta" => text.on_magenta(),
        "bgCyan" => text.on_cyan(),
        "bgWhite" => text.on_white(),
        "bgBlackBright" => text.on_bright_black(),
        "bgRedBright" => text.on_bright_red(),
        "bgGreenBright" => text.on_bright_green(),
        "bgYellowBright" => text.on_bright_yellow(),
        "bgBlueBright" => text.on_bright_blue(),
        "bgMagentaBright" => text.on_bright_magenta(),
        "bgCyanBright" => text.on_bright_cyan(),
        "bgWhiteBright" => text.on_bright_white(),
        _ => text,
    }
    .to_string()
}

#[cfg(test)]
pub(crate) mod test_colors {
    /// Lets `colored` draw in tests, which have no terminal. No test turns it off
    pub fn on() {
        colored::control::set_override(true);
    }

    /// The text without its SGR escapes
    pub fn strip(text: &str) -> String {
        regex::Regex::new("\x1b\\[[0-9;]*m")
            .unwrap()
            .replace_all(text, "")
            .into_owned()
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
        let name = self.paint(color, &format!(" {} ", cli_name()));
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
        format_command(id, self.colors)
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
            TaskStatus::Stopped => self.paint("cyan", SQUARE),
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
pub(super) use crate::native::tui::status_icons::{CROSS, NEXT_TRACK, SQUARE, TICK};
/// `output.cliName`, and what `output.formatCommand` puts before and after
/// its argument, which a wrapper such as Lerna changes
#[derive(Default)]
pub struct OutputNames {
    pub cli_name: Option<String>,
    pub command: Option<(String, String)>,
}

impl OutputNames {
    fn cli_name(&self) -> &str {
        self.cli_name.as_deref().unwrap_or("NX")
    }

    /// `output.formatCommand(id)`
    fn command(&self, id: &str, colors: bool) -> String {
        match &self.command {
            Some((before, after)) => format!("{before}{id}{after}"),
            None => format!("{} {id}", paint("dim", "nx run", colors)),
        }
    }
}

static OUTPUT_NAMES: std::sync::RwLock<OutputNames> = std::sync::RwLock::new(OutputNames {
    cli_name: None,
    command: None,
});

pub fn set_output_names(names: OutputNames) {
    *OUTPUT_NAMES.write().unwrap() = names;
}

fn cli_name() -> String {
    OUTPUT_NAMES.read().unwrap().cli_name().to_string()
}

pub fn format_command(id: &str, colors: bool) -> String {
    OUTPUT_NAMES.read().unwrap().command(id, colors)
}

/// `output.warn`'s title line: `applyNxPrefix('yellow', pc.yellow(title))`
pub fn warn_title(title: &str, colors: bool) -> String {
    let nx = paint("yellow", &format!(" {} ", cli_name()), colors);
    let nx = paint("inverse", &paint("bold", &nx, colors), colors);
    format!("{nx}  {}", paint("yellow", title, colors))
}

// figures, which draws it plainer on Windows
pub(super) const ELLIPSIS: &str = if cfg!(windows) { "..." } else { "\u{2026}" };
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

    #[test]
    fn warn_title_is_output_warn_s() {
        test_colors::on();
        assert_eq!(warn_title("t", false), " NX   t");
        let colored = warn_title("t", true);
        assert_eq!(test_colors::strip(&colored), " NX   t");
        assert!(colored.contains("\x1b[33m"), "{colored:?}");
    }
    use crate::native::terminal::Lines;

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
            label: "batch exec 1",
            worst: TaskStatus::Failure,
            grouping: true,
            log,
            trailer: Some("boom"),
            redirects: &redirects,
        };
        let note = "(output in \"batch exec 1\" above)";
        let opened = Some(OpenFile(std::fs::File::open(&path).unwrap()));
        assert_eq!(
            written(fold(opened)),
            format!(
                "{EOL}::group::\u{274c} > batch exec 1{EOL}{EOL}log\nboom{EOL}::endgroup::{EOL}{CROSS}  nx run a:t  {note}{EOL}{SQUARE}  nx run b:t  {note}{EOL}"
            )
        );
        // `copyFileToStream` skips a log it cannot open
        assert_eq!(
            written(fold(None)),
            format!(
                "{EOL}::group::\u{274c} > batch exec 1{EOL}{EOL}boom{EOL}::endgroup::{EOL}{CROSS}  nx run a:t  {note}{EOL}{SQUARE}  nx run b:t  {note}{EOL}"
            )
        );
    }

    #[test]
    fn a_wrapper_s_cli_name_and_command_format_replace_nx_s() {
        let lerna = OutputNames {
            cli_name: Some("Lerna (powered by Nx)".into()),
            command: Some((String::new(), String::new())),
        };
        assert_eq!(lerna.cli_name(), "Lerna (powered by Nx)");
        assert_eq!(lerna.command("p:t --x", false), "p:t --x");
        let nx = OutputNames::default();
        assert_eq!(nx.cli_name(), "NX");
        assert_eq!(nx.command("p:t", false), "nx run p:t");
    }
}
