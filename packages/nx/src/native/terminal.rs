//! fd 1 and fd 2, written from one ordered queue on one thread: Rust's text,
//! and JS's writes, which `process.stdout.write` routes here while the native
//! orchestrator owns the terminal. A pty and a direct fork write past it, so
//! the queue is flushed before either starts. One cursor spans both streams,
//! as `output`'s `atLineStart` does.

#[cfg(not(unix))]
use std::io::{self, Write};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc::{self, Sender};
use std::sync::{LazyLock, Mutex, OnceLock};
use std::time::Duration;

use tokio::sync::{oneshot, watch};

use napi::Either;
use napi::bindgen_prelude::Buffer;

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

enum Queued {
    /// One call's pieces, which stay together when threads send at once
    Pieces(Vec<Piece>),
    /// Runs once everything queued before it is written
    Flush(Box<dyn FnOnce() + Send>),
}

/// The writer thread's queue, or `None` if the thread could not start
fn queue() -> Option<&'static Sender<Queued>> {
    static QUEUE: OnceLock<Option<Sender<Queued>>> = OnceLock::new();
    QUEUE
        .get_or_init(|| {
            let (tx, rx) = mpsc::channel();
            std::thread::Builder::new()
                .name("nx-terminal".into())
                .spawn(move || write_all(rx))
                .ok()
                .map(|_| tx)
        })
        .as_ref()
}

/// Queues `pieces`, in order with every other write
pub fn send(pieces: Vec<Piece>) {
    #[cfg(test)]
    let Some(pieces) = capture::take(pieces) else {
        return;
    };
    match queue() {
        Some(queue) => {
            let _ = queue.send(Queued::Pieces(pieces));
        }
        // With no writer thread, the sender writes
        None => {
            static WRITER: LazyLock<Mutex<Writer>> = LazyLock::new(Mutex::default);
            let mut writer = WRITER.lock().unwrap_or_else(|e| e.into_inner());
            writer.write(pieces);
        }
    }
}

/// Native orchestrators alive, and those of them under the TUI
static OWNERS: AtomicUsize = AtomicUsize::new(0);
/// Where the writer left the cursor
static AT_LINE_START: AtomicBool = AtomicBool::new(true);
static TUI_OWNERS: AtomicUsize = AtomicUsize::new(0);

/// Held while a native orchestrator lives: native logs then join the queue,
/// or, under the TUI, reach only the TUI's own log
pub struct Owner {
    tui: bool,
}

impl Owner {
    pub fn new(tui: bool) -> Self {
        owners(tui).fetch_add(1, Ordering::Relaxed);
        Owner { tui }
    }
}

impl Drop for Owner {
    fn drop(&mut self) {
        let owners = owners(self.tui);
        let release = || {
            owners.fetch_sub(1, Ordering::Relaxed);
        };
        // Released once its logs are written, so none goes to stdout before them
        if self.tui || !after_written(release) {
            release();
        }
    }
}

fn owners(tui: bool) -> &'static AtomicUsize {
    if tui { &TUI_OWNERS } else { &OWNERS }
}

/// Where a native log is written
pub enum LogRoute {
    Stdout,
    Queue,
    Nowhere,
}

pub fn log_route() -> LogRoute {
    if TUI_OWNERS.load(Ordering::Relaxed) > 0 {
        LogRoute::Nowhere
    } else if OWNERS.load(Ordering::Relaxed) > 0 {
        LogRoute::Queue
    } else {
        LogRoute::Stdout
    }
}

/// Bytes `write_fd` has written
static WRITTEN: AtomicUsize = AtomicUsize::new(0);
/// Whether the writer thread waits for a non-blocking fd's reader
static POLLING: AtomicBool = AtomicBool::new(false);

/// How long the flush at exit waits on a pipe whose reader takes nothing
const STALL: Duration = Duration::from_secs(5);

/// Runs `f` once everything queued is written; false if there is no queue
fn after_written(f: impl FnOnce() + Send + 'static) -> bool {
    queue().is_some_and(|queue| queue.send(Queued::Flush(Box::new(f))).is_ok())
}

/// Returns once everything queued before it is written, however long the
/// reader takes
pub fn flush() {
    let (done, wait) = mpsc::channel();
    if after_written(move || drop(done.send(()))) {
        let _ = wait.recv();
    }
}

/// Set once a run is stopped: JS's flushes no longer wait, as nx exits
static STOPPED: LazyLock<watch::Sender<bool>> = LazyLock::new(|| watch::Sender::new(false));

pub fn stop_waiting() {
    STOPPED.send_replace(true);
}

/// `flush` for JS, which awaits it as `output.drain()`, until `stopped`
async fn flushed_until(stopped: impl Future<Output = ()>) {
    let (done, written) = oneshot::channel();
    if after_written(move || drop(done.send(()))) {
        tokio::select! {
            _ = written => {}
            _ = stopped => {}
        }
    }
}

async fn flushed() {
    let mut stopped = STOPPED.subscribe();
    flushed_until(async move {
        let _ = stopped.wait_for(|stopped| *stopped).await;
    })
    .await
}

/// `flush` as nx exits mid-run: a POSIX pipe whose reader takes nothing for
/// `STALL` loses the rest, as Node's exit loses what it has not written
fn flush_at_exit() {
    // A reader that stalled one flush, and has taken nothing since, stalls the next
    static STALLED_AT: AtomicUsize = AtomicUsize::new(usize::MAX);
    if WRITTEN.load(Ordering::Relaxed) == STALLED_AT.load(Ordering::Relaxed)
        && POLLING.load(Ordering::Relaxed)
    {
        return;
    }
    let (done, wait) = mpsc::channel();
    if after_written(move || drop(done.send(())))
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
    let mut writer = Writer::default();
    for queued in rx {
        match queued {
            Queued::Pieces(pieces) => writer.write(pieces),
            Queued::Flush(then) => then(),
        }
    }
}

/// Writes pieces to fd 1 and fd 2, in the order it is given them
#[derive(Default)]
struct Writer {
    lines: Lines,
    streams: [Stream; 2],
}

impl Writer {
    fn write(&mut self, pieces: Vec<Piece>) {
        for piece in pieces {
            match piece {
                Piece::File(OpenFile(mut file)) => {
                    use std::io::Read;
                    let mut chunk = vec![0; 64 * 1024];
                    // A read that fails ends the copy, as a throwing stream would
                    while let Ok(read @ 1..) = file.read(&mut chunk) {
                        let text = chunk[..read].to_vec();
                        if let Some((text, _)) = self.lines.resolve(Piece::Text {
                            text,
                            stderr: false,
                        }) {
                            self.streams[0].write(&text, false);
                        }
                    }
                }
                piece => {
                    if let Some((text, stderr)) = self.lines.resolve(piece) {
                        self.streams[stderr as usize].write(&text, stderr);
                    }
                }
            }
        }
        AT_LINE_START.store(self.lines.at_line_start, Ordering::Relaxed);
    }
}

/// Where the terminal's cursor is, and what each piece writes there
pub(crate) struct Lines {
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
    pub(crate) fn resolve(&mut self, piece: Piece) -> Option<(Vec<u8>, bool)> {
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
            // The writer copies it
            Piece::File(_) => {}
        }
        None
    }
}

/// Lets a test take what this thread sends, in place of the terminal
#[cfg(test)]
pub(crate) mod capture {
    use super::Piece;
    use std::cell::RefCell;

    thread_local! {
        static CAPTURED: RefCell<Option<Vec<Piece>>> = const { RefCell::new(None) };
    }

    /// Runs `f`, and returns what it sent
    pub(crate) fn sent(f: impl FnOnce()) -> Vec<Piece> {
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

/// Starts the queue's cursor where JS's `output` left it, as the queue takes over
#[napi]
pub fn note_terminal_line_start(at_line_start: bool) {
    send(vec![Piece::External {
        ends_line: at_line_start,
    }]);
}

/// Whether the cursor is at a line's start once everything queued is written
#[napi]
pub async fn terminal_at_line_start() -> bool {
    flushed().await;
    AT_LINE_START.load(Ordering::Relaxed)
}

/// Drops what is queued for the terminal from now on
#[napi]
pub fn silence_terminal() {
    send(vec![Piece::Silence]);
}

/// Resolves once everything queued for the terminal is written, or once a
/// run is stopped
#[napi]
pub async fn flush_terminal() {
    flushed().await
}

/// Returns once everything queued for the terminal is written, or once its
/// reader stalls
#[napi]
pub fn flush_terminal_at_exit() {
    flush_at_exit();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[tokio::test]
    async fn a_flush_js_awaits_ends_once_a_run_is_stopped() {
        // The writer waits on a file that has nothing to read yet
        let (read, write) = std::io::pipe().unwrap();
        let file = std::fs::File::from(std::os::fd::OwnedFd::from(read));
        send(vec![Piece::File(OpenFile(file))]);
        let (stop, stopped) = oneshot::channel::<()>();
        let flushed = flushed_until(async {
            let _ = stopped.await;
        });
        tokio::pin!(flushed);
        let waited = tokio::time::timeout(Duration::from_millis(100), &mut flushed).await;
        assert!(waited.is_err(), "the flush did not wait for the writer");
        stop.send(()).unwrap();
        tokio::time::timeout(Duration::from_secs(1), flushed)
            .await
            .expect("the flush outlived the stop");
        drop(write);
    }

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

    /// Run by `a_flush_waits_on_a_reader_that_pauses_past_the_exit_limit`,
    /// with fd 1 its pipe
    #[cfg(unix)]
    #[test]
    #[ignore]
    fn queues_then_flushes_then_exits() {
        use nix::fcntl::{FcntlArg, OFlag, fcntl};
        if std::env::var_os("TERMINAL_FLUSH_CHILD_TEST").is_none() {
            return;
        }
        // As Node leaves a pipe
        fcntl(std::io::stdout(), FcntlArg::F_SETFL(OFlag::O_NONBLOCK)).unwrap();
        send(vec![Piece::Text {
            text: vec![b'x'; 1 << 20],
            stderr: false,
        }]);
        std::io::Write::write_all(&mut std::io::stderr(), b"flushing\n").unwrap();
        flush();
        // Without waiting on the writer, as Node's exit
        std::process::exit(0);
    }

    #[cfg(unix)]
    #[test]
    fn a_flush_waits_on_a_reader_that_pauses_past_the_exit_limit() {
        use std::io::{BufRead, Read};
        let mut child = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--ignored",
                "--exact",
                "native::terminal::tests::queues_then_flushes_then_exits",
            ])
            .env("TERMINAL_FLUSH_CHILD_TEST", "1")
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        let mut flushing = String::new();
        std::io::BufReader::new(child.stderr.take().unwrap())
            .read_line(&mut flushing)
            .unwrap();
        assert_eq!(flushing, "flushing\n");
        // Past `STALL`, and the stall check's tick
        std::thread::sleep(STALL + Duration::from_secs(1));
        let mut got = vec![];
        child.stdout.take().unwrap().read_to_end(&mut got).unwrap();
        child.wait().unwrap();
        assert_eq!(got.iter().filter(|&&b| b == b'x').count(), 1 << 20);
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
}
