use napi::Either;
use napi::bindgen_prelude::Buffer;
use nx_core::terminal;

/// Queues JS's write to stdout or stderr, while the native orchestrator owns them
#[napi]
pub fn write_terminal(chunk: Either<String, Buffer>, stderr: bool) {
    let text = match chunk {
        Either::A(text) => text.into_bytes(),
        Either::B(bytes) => bytes.to_vec(),
    };
    terminal::write_terminal(text, stderr);
}

/// `output`'s `ensureLineStart`, decided where the queue is written
#[napi]
pub fn ensure_terminal_line_start() {
    terminal::ensure_terminal_line_start();
}

/// Starts the queue's cursor where JS's `output` left it, as the queue takes over
#[napi]
pub fn note_terminal_line_start(at_line_start: bool) {
    terminal::note_terminal_line_start(at_line_start);
}

/// Whether the cursor is at a line's start once everything queued is written
#[napi]
pub async fn terminal_at_line_start() -> bool {
    terminal::terminal_at_line_start().await
}

/// Drops what is queued for the terminal from now on
#[napi]
pub fn silence_terminal() {
    terminal::silence_terminal();
}

/// Resolves once everything queued for the terminal is written
#[napi]
pub async fn flush_terminal() {
    terminal::flushed().await
}

/// Returns once everything queued for the terminal is written, or once its
/// reader stalls
#[napi]
pub fn flush_terminal_at_exit() {
    terminal::flush_at_exit();
}
