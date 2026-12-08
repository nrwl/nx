//! The terminal under the native orchestrator. Rust writes fd 1 and fd 2 from
//! one ordered queue: its own text, formatted as JS's `output` formats it, and
//! JS's writes, which `process.stdout.write` routes here for the run. A pty and
//! a direct fork write past it, so the queue is flushed before either starts.
//! One cursor spans both streams, as `output`'s `atLineStart` does.

#[cfg(not(unix))]
use std::io::{self, Write};
use std::sync::OnceLock;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc::{self, Sender};
use std::time::Duration;

use napi::Either;
use napi::bindgen_prelude::Buffer;

use super::core::output_style::paint;
use super::host::TaskStatus;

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

/// A file copied to the terminal a chunk at a time, as `copyFileToStream` does
pub struct OpenFile(pub std::fs::File);

impl std::fmt::Debug for OpenFile {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("OpenFile")
    }
}

impl PartialEq for OpenFile {
    fn eq(&self, _: &Self) -> bool {
        false
    }
}

impl Eq for OpenFile {}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum LogLevel {
    Info,
    Warning,
    Error,
}

/// What one write puts on the queue
#[derive(Debug, PartialEq, Eq)]
pub enum Piece {
    Text {
        text: Vec<u8>,
        stderr: bool,
    },
    /// `ensureLineStart`: an EOL on stdout unless the cursor is at a line's start
    FreshLine,
    /// Moves the cursor as `noteExternalWrite` does, writing nothing
    External {
        ends_line: bool,
    },
    /// Drops everything after it, as JS's writes go quiet after Ctrl-C
    Silence,
    /// A file's bytes, to stdout
    File(OpenFile),
}

pub const EOL: &str = if cfg!(windows) { "\r\n" } else { "\n" };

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

enum Queued {
    Piece(Piece),
    Flush(Sender<()>),
}

fn queue() -> &'static Sender<Queued> {
    static QUEUE: OnceLock<Sender<Queued>> = OnceLock::new();
    QUEUE.get_or_init(|| {
        let (tx, rx) = mpsc::channel();
        std::thread::Builder::new()
            .name("nx-terminal".into())
            .spawn(move || write_all(rx))
            .expect("the terminal writer thread");
        tx
    })
}

/// Queues `pieces`, in order with every other write
pub fn send(pieces: Vec<Piece>) {
    #[cfg(test)]
    let Some(pieces) = capture::take(pieces) else {
        return;
    };
    // One call's pieces stay together when threads send at once
    static SENDING: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _sending = SENDING.lock().unwrap_or_else(|e| e.into_inner());
    for piece in pieces {
        let _ = queue().send(Queued::Piece(piece));
    }
}

/// Bytes `write_fd` has written
static WRITTEN: AtomicUsize = AtomicUsize::new(0);
/// Whether the writer thread waits for a non-blocking fd's reader
static POLLING: AtomicBool = AtomicBool::new(false);

/// How long `flush` waits on a pipe whose reader takes nothing
const STALL: Duration = Duration::from_secs(5);

/// Returns once everything queued before it is written. A POSIX pipe whose reader
/// stops reading loses the rest, as Node's exit does; a terminal is waited on.
pub fn flush() {
    // A reader that stalled one flush, and has taken nothing since, stalls the next
    static STALLED_AT: AtomicUsize = AtomicUsize::new(usize::MAX);
    if WRITTEN.load(Ordering::Relaxed) == STALLED_AT.load(Ordering::Relaxed)
        && POLLING.load(Ordering::Relaxed)
    {
        return;
    }
    let (done, wait) = mpsc::channel();
    if queue().send(Queued::Flush(done)).is_ok()
        && let Some(at) = wait_while_writing(&wait, &WRITTEN, &POLLING, STALL)
    {
        STALLED_AT.store(at, Ordering::Relaxed);
    }
}

/// Waits for `wait`, unless the writer polls with `written` still for `stall`:
/// then it returns what was written by then
fn wait_while_writing(
    wait: &mpsc::Receiver<()>,
    written: &AtomicUsize,
    polling: &AtomicBool,
    stall: Duration,
) -> Option<usize> {
    let mut seen = written.load(Ordering::Relaxed);
    let mut since = std::time::Instant::now();
    while let Err(mpsc::RecvTimeoutError::Timeout) = wait.recv_timeout(stall / 10) {
        let now = written.load(Ordering::Relaxed);
        if now != seen || !polling.load(Ordering::Relaxed) {
            (seen, since) = (now, std::time::Instant::now());
        } else if since.elapsed() >= stall {
            return Some(now);
        }
    }
    None
}

fn write_all(rx: mpsc::Receiver<Queued>) {
    let mut lines = Lines::default();
    let mut streams = [Stream::default(), Stream::default()];
    for queued in rx {
        match queued {
            Queued::Piece(Piece::File(OpenFile(mut file))) => {
                use std::io::Read;
                let mut chunk = vec![0; 64 * 1024];
                // A read that fails ends the copy, as a throwing stream would
                while let Ok(read @ 1..) = file.read(&mut chunk) {
                    let text = chunk[..read].to_vec();
                    if let Some((text, _)) = lines.resolve(Piece::Text {
                        text,
                        stderr: false,
                    }) {
                        streams[0].write(&text, false);
                    }
                }
            }
            Queued::Piece(piece) => {
                if let Some((text, stderr)) = lines.resolve(piece) {
                    streams[stderr as usize].write(&text, stderr);
                }
            }
            Queued::Flush(done) => {
                let _ = done.send(());
            }
        }
    }
}

/// Where the terminal's cursor is, and what each piece writes there
pub(super) struct Lines {
    at_line_start: bool,
    silent: bool,
}

impl Default for Lines {
    fn default() -> Self {
        Self {
            at_line_start: true,
            silent: false,
        }
    }
}

impl Lines {
    /// The bytes `piece` writes, and whether to stderr
    pub(super) fn resolve(&mut self, piece: Piece) -> Option<(Vec<u8>, bool)> {
        match piece {
            Piece::Silence => self.silent = true,
            _ if self.silent => {}
            Piece::Text { text, stderr } => {
                let &last = text.last()?;
                self.at_line_start = last == b'\n';
                return Some((text, stderr));
            }
            Piece::FreshLine if !self.at_line_start => {
                self.at_line_start = true;
                return Some((EOL.as_bytes().to_vec(), false));
            }
            Piece::FreshLine => {}
            Piece::External { ends_line } => self.at_line_start = ends_line,
            // The writer thread copies it
            Piece::File(_) => {}
        }
        None
    }
}

/// Lets a test take what this thread sends, in place of the terminal
#[cfg(test)]
pub(super) mod capture {
    use super::Piece;
    use std::cell::RefCell;

    thread_local! {
        static CAPTURED: RefCell<Option<Vec<Piece>>> = const { RefCell::new(None) };
    }

    /// Runs `f`, and returns what it sent
    pub(in super::super) fn sent(f: impl FnOnce()) -> Vec<Piece> {
        CAPTURED.with(|c| *c.borrow_mut() = Some(vec![]));
        f();
        CAPTURED.with(|c| c.borrow_mut().take()).unwrap()
    }

    pub(super) fn take(pieces: Vec<Piece>) -> Option<Vec<Piece>> {
        CAPTURED.with(|c| match c.borrow_mut().as_mut() {
            Some(captured) => {
                captured.extend(pieces);
                None
            }
            None => Some(pieces),
        })
    }
}

/// A character split across writes, held for the next, where a Windows
/// console needs whole characters
#[derive(Default)]
struct Stream {
    #[cfg(not(unix))]
    carry: crate::native::pseudo_terminal::utf8_carry::Utf8Carry,
}

/// All of `bytes` to `fd`, waiting while it is full: libuv leaves a stdio pipe
/// non-blocking, where std's `write_all` gives up
#[cfg(unix)]
fn write_fd(fd: std::os::fd::RawFd, mut bytes: &[u8]) {
    use nix::errno::Errno;
    use nix::poll::{PollFd, PollFlags, PollTimeout, poll};
    use std::os::fd::BorrowedFd;
    // SAFETY: fd 1 and 2 stay open for the process's life
    let fd = unsafe { BorrowedFd::borrow_raw(fd) };
    while !bytes.is_empty() {
        match nix::unistd::write(fd, bytes) {
            Ok(0) => return,
            Ok(written) => {
                WRITTEN.fetch_add(written, Ordering::Relaxed);
                bytes = &bytes[written..];
            }
            Err(Errno::EINTR) => {}
            Err(Errno::EAGAIN) => {
                let mut fds = [PollFd::new(fd, PollFlags::POLLOUT)];
                POLLING.store(true, Ordering::Relaxed);
                let polled = poll(&mut fds, PollTimeout::NONE);
                POLLING.store(false, Ordering::Relaxed);
                if polled.is_err_and(|e| e != Errno::EINTR) {
                    return;
                }
            }
            Err(_) => return,
        }
    }
}

impl Stream {
    // A closed pipe or full disk loses the text, as Node's ignored write errors do
    #[cfg(unix)]
    fn write(&mut self, bytes: &[u8], stderr: bool) {
        write_fd(if stderr { 2 } else { 1 }, bytes);
    }

    // Windows' stdio pipes block, and a console takes whole characters
    #[cfg(not(unix))]
    fn write(&mut self, bytes: &[u8], stderr: bool) {
        use std::io::IsTerminal;
        let mut out: Box<dyn Write> = match stderr {
            true => Box::new(io::stderr().lock()),
            false => Box::new(io::stdout().lock()),
        };
        let console = match stderr {
            true => io::stderr().is_terminal(),
            false => io::stdout().is_terminal(),
        };
        let _ = match console {
            true => out.write_all(self.carry.feed(bytes).as_bytes()),
            false => out.write_all(bytes),
        };
        let _ = out.flush();
    }
}

/// Queues JS's write to stdout or stderr, while the native orchestrator owns them
#[napi]
pub fn write_terminal(chunk: Either<String, Buffer>, stderr: bool) {
    let text = match chunk {
        Either::A(text) => text.into_bytes(),
        Either::B(bytes) => bytes.to_vec(),
    };
    send(vec![Piece::Text { text, stderr }]);
}

/// `output`'s `ensureLineStart`, decided where the queue is written
#[napi]
pub fn ensure_terminal_line_start() {
    send(vec![Piece::FreshLine]);
}

/// Drops what is queued for the terminal from now on
#[napi]
pub fn silence_terminal() {
    send(vec![Piece::Silence]);
}

/// Returns once everything queued for the terminal is written
#[napi]
pub fn flush_terminal() {
    flush();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn waits_out_a_full_non_blocking_pipe() {
        use nix::fcntl::{FcntlArg, OFlag, fcntl};
        use std::io::Read;
        use std::os::fd::AsRawFd;
        let (read, write) = nix::unistd::pipe().unwrap();
        fcntl(&write, FcntlArg::F_SETFL(OFlag::O_NONBLOCK)).unwrap();
        let reader = std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(200));
            let mut read = std::fs::File::from(read);
            let mut got = vec![];
            read.read_to_end(&mut got).unwrap();
            got.len()
        });
        write_fd(write.as_raw_fd(), &vec![b'x'; 1 << 20]);
        drop(write);
        assert_eq!(reader.join().unwrap(), 1 << 20);
    }

    #[test]
    fn waits_on_a_slow_reader_or_a_blocking_write_but_not_a_stalled_pipe() {
        use std::time::Instant;
        let stall = Duration::from_millis(200);
        let polling = AtomicBool::new(true);
        let written = std::sync::Arc::new(AtomicUsize::new(0));
        let (done, wait) = mpsc::channel();
        let writer = {
            let written = written.clone();
            std::thread::spawn(move || {
                for _ in 0..6 {
                    std::thread::sleep(stall / 2);
                    written.fetch_add(1, Ordering::Relaxed);
                }
                let _ = done.send(());
            })
        };
        let start = Instant::now();
        assert_eq!(wait_while_writing(&wait, &written, &polling, stall), None);
        assert!(start.elapsed() >= stall * 3, "gave up on a slow reader");
        writer.join().unwrap();

        let (done, wait) = mpsc::channel();
        let writer = std::thread::spawn(move || {
            std::thread::sleep(stall * 3);
            let _ = done.send(());
        });
        let start = Instant::now();
        let blocking = AtomicBool::new(false);
        assert_eq!(
            wait_while_writing(&wait, &AtomicUsize::new(0), &blocking, stall),
            None
        );
        assert!(start.elapsed() >= stall * 3, "gave up on a blocking write");
        writer.join().unwrap();

        let (_done, wait) = mpsc::channel();
        let start = Instant::now();
        assert_eq!(
            wait_while_writing(&wait, &AtomicUsize::new(0), &polling, stall),
            Some(0)
        );
        assert!(start.elapsed() < stall * 3, "waited on a stalled reader");
    }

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
