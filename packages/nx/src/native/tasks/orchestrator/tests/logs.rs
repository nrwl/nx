//! What a run logs, captured for tests to read

use super::*;

/// Hands each `info!`, `warn!` and `error!` to the host of this thread's orchestrator
struct HostLogs;

impl<S: tracing::Subscriber> tracing_subscriber::Layer<S> for HostLogs {
    fn on_event(&self, event: &tracing::Event<'_>, _: tracing_subscriber::layer::Context<'_, S>) {
        let level = *event.metadata().level();
        if level > tracing::Level::INFO {
            return;
        }
        let mut message = String::new();
        event.record(
            &mut |field: &tracing::field::Field, value: &dyn std::fmt::Debug| {
                if field.name() == "message" {
                    message = format!("{value:?}");
                }
            },
        );
        LOGGING_TO.with(|host| {
            if let Some(host) = host.borrow().upgrade() {
                host.logged(level, &message);
            }
        });
    }
}

/// Gives this thread a subscriber for `HostLogs`, under any `Traced` sets
fn hear_logs() {
    use tracing_subscriber::prelude::*;
    thread_local! {
        // The logger's own subscriber is the global one, even in tests
        static HEARING: tracing::subscriber::DefaultGuard =
            tracing::subscriber::set_default(tracing_subscriber::registry().with(HostLogs));
    }
    HEARING.with(|_| {});
}

/// Logs the orchestrator traces from now on reach `host`
pub(super) fn log_to(host: &Rc<FakeHost>) {
    hear_logs();
    LOGGING_TO.with(|to| *to.borrow_mut() = Rc::downgrade(host));
}

/// What `f` warned of through `logger_warn`, a line each
pub(super) fn warned<T>(f: impl FnOnce() -> T) -> (T, Vec<String>) {
    use crate::native::terminal::{Piece, capture};
    let mut out = None;
    let pieces = capture::sent(|| out = Some(f()));
    let warned = pieces
        .into_iter()
        .filter_map(|p| match p {
            Piece::Text { text, stderr: true } => {
                Some(String::from_utf8_lossy(&text).trim_end().to_string())
            }
            _ => None,
        })
        .collect();
    (out.unwrap(), warned)
}

/// The `tracing` debug messages on this thread while its guard lives
#[derive(Clone, Default)]
pub(super) struct Traced(Arc<Mutex<Vec<u8>>>);

impl Traced {
    pub(super) fn capture(&self) -> tracing::subscriber::DefaultGuard {
        use tracing_subscriber::prelude::*;
        hear_logs();
        let traced = self.clone();
        tracing::subscriber::set_default(
            tracing_subscriber::fmt()
                .with_max_level(tracing::Level::DEBUG)
                .without_time()
                .with_level(false)
                .with_target(false)
                .with_ansi(false)
                .with_writer(move || traced.clone())
                .finish()
                .with(HostLogs),
        )
    }

    pub(super) fn messages(&self) -> Vec<String> {
        let bytes = self.0.lock().unwrap();
        String::from_utf8_lossy(&bytes)
            .lines()
            .map(str::to_string)
            .collect()
    }
}

impl std::io::Write for Traced {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(buf);
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// What Rust printed to stderr through `log`
pub(super) fn errors_logged(host: &FakeHost) -> Vec<String> {
    calls_of(host, "log")
        .iter()
        .filter(|c| c["error"] == true)
        .map(|c| c["message"].as_str().unwrap().to_string())
        .collect()
}

/// Where the `log` call with `message` falls in the host's log, which also
/// holds rows events
pub(super) fn logged_at(host: &FakeHost, message: &str) -> usize {
    let nth = calls_of(host, "log")
        .iter()
        .position(|c| c["message"] == message)
        .unwrap_or_else(|| panic!("no \"{message}\" in {:#?}", host.calls.borrow()));
    let log = host.log.borrow();
    (0..log.len())
        .filter(|&i| log[i] == "log ")
        .nth(nth)
        .unwrap()
}
