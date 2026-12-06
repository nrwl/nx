//! The terminal under the native orchestrator. Rust writes every byte to fd 1
//! and fd 2 from one ordered queue: its own text, formatted as JS's `output`
//! formats it, and JS's writes, which `process.stdout.write` routes here for
//! the run. One cursor spans both streams, as `output`'s `atLineStart` does.

use std::io::{self, Write};
use std::sync::OnceLock;
use std::sync::mpsc::{self, Sender};

use napi::Either;
use napi::bindgen_prelude::Buffer;

use super::core::output_style::paint;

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
}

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
}

const EOL: &str = if cfg!(windows) { "\r\n" } else { "\n" };

/// The pieces `entry` writes, as JS writes them
pub fn render(entry: &Entry, colors: bool) -> Vec<Piece> {
    let text = |text: String, stderr: bool| Piece::Text {
        text: text.into_bytes(),
        stderr,
    };
    match *entry {
        Entry::TaskOutput { chunk, stderr } => vec![text(chunk.to_string(), stderr)],
        Entry::External { chunk } => vec![Piece::External {
            ends_line: chunk.ends_with('\n'),
        }],
        Entry::Warn { title, body_lines } => {
            vec![text(block("yellow", title, body_lines, colors), true)]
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
            let title = "Recursive task invocation detected";
            vec![text(block("red", title, &body, colors), true)]
        }
    }
}

/// `output.warn` or `output.error`, which have no slug here
fn block(color: &str, title: &str, body_lines: &[String], colors: bool) -> String {
    let title = paint(color, title, colors);
    let name = paint(color, " NX ", colors);
    let prefix = paint("inverse", &paint("bold", &name, colors), colors);
    let mut out = format!("{EOL}{prefix}  {title}{EOL}");
    if !body_lines.is_empty() {
        out.push_str(EOL);
        for line in body_lines {
            out.push_str(line);
            out.push_str(EOL);
        }
    }
    out.push_str(EOL);
    out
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
    for piece in pieces {
        let _ = queue().send(Queued::Piece(piece));
    }
}

/// Returns once everything queued before it is written
pub fn flush() {
    let (done, wait) = mpsc::channel();
    if queue().send(Queued::Flush(done)).is_ok() {
        let _ = wait.recv();
    }
}

fn write_all(rx: mpsc::Receiver<Queued>) {
    let mut at_line_start = true;
    let mut silent = false;
    let mut streams = [Stream::default(), Stream::default()];
    for queued in rx {
        match queued {
            Queued::Piece(Piece::Silence) => silent = true,
            Queued::Piece(_) if silent => {}
            Queued::Piece(Piece::Text { text, stderr }) => {
                if let Some(&last) = text.last() {
                    at_line_start = last == b'\n';
                    streams[stderr as usize].write(&text, stderr);
                }
            }
            Queued::Piece(Piece::FreshLine) => {
                if !at_line_start {
                    streams[0].write(EOL.as_bytes(), false);
                    at_line_start = true;
                }
            }
            Queued::Piece(Piece::External { ends_line }) => at_line_start = ends_line,
            Queued::Flush(done) => {
                let _ = done.send(());
            }
        }
    }
}

/// A character split across writes, held for the next, where a Windows
/// console needs whole characters
#[derive(Default)]
struct Stream {
    carry: Vec<u8>,
}

impl Stream {
    fn write(&mut self, bytes: &[u8], stderr: bool) {
        let mut out: Box<dyn Write> = match stderr {
            true => Box::new(io::stderr().lock()),
            false => Box::new(io::stdout().lock()),
        };
        let whole = cfg!(windows) && {
            use std::io::IsTerminal;
            match stderr {
                true => io::stderr().is_terminal(),
                false => io::stdout().is_terminal(),
            }
        };
        // A closed pipe or full disk loses the text, as Node's ignored write errors do
        let _ = match whole {
            true => out.write_all(self.decode(bytes).as_bytes()),
            false => out.write_all(bytes),
        };
        let _ = out.flush();
    }

    /// `bytes` after the carry, as UTF-8, minus a character it splits
    fn decode(&mut self, bytes: &[u8]) -> String {
        self.carry.extend_from_slice(bytes);
        let mut text = String::new();
        let mut rest = &self.carry[..];
        loop {
            match std::str::from_utf8(rest) {
                Ok(valid) => {
                    text.push_str(valid);
                    rest = &[];
                    break;
                }
                Err(e) => {
                    let (valid, after) = rest.split_at(e.valid_up_to());
                    text.push_str(std::str::from_utf8(valid).unwrap_or_default());
                    match e.error_len() {
                        Some(bad) => {
                            text.push(char::REPLACEMENT_CHARACTER);
                            rest = &after[bad..];
                        }
                        None => {
                            rest = after;
                            break;
                        }
                    }
                }
            }
        }
        self.carry = rest.to_vec();
        text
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

    fn text(entry: Entry, colors: bool) -> (String, bool) {
        match render(&entry, colors).pop() {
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
        assert_eq!(text(bare, false).0, format!("{EOL} NX   t{EOL}{EOL}"));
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

    #[test]
    fn keeps_a_split_character_for_the_next_write() {
        let mut stream = Stream::default();
        let e_acute = "é".as_bytes();
        assert_eq!(stream.decode(&[b'a', e_acute[0]]), "a");
        assert_eq!(stream.decode(&[e_acute[1], b'b']), "éb");
        assert_eq!(stream.decode(&[0xff, b'c']), "\u{fffd}c");
    }
}
