pub mod console;

use colored::{ColoredString, Colorize};
use std::env;
use std::fs::create_dir_all;
use std::io::IsTerminal;
use tracing::{Event, Level, Subscriber};
use tracing_appender::rolling::{RollingFileAppender, Rotation};
use tracing_subscriber::fmt::{
    FmtContext, FormatEvent, FormatFields, FormattedFields, MakeWriter, format,
};
use tracing_subscriber::prelude::*;
use tracing_subscriber::registry::LookupSpan;
use tracing_subscriber::{EnvFilter, Layer};
use tui_logger::TuiTracingSubscriberLayer;

struct NxLogFormatter {
    colors: bool,
    stdout_is_terminal: bool,
}
impl<S, N> FormatEvent<S, N> for NxLogFormatter
where
    S: Subscriber + for<'a> LookupSpan<'a>,
    N: for<'a> FormatFields<'a> + 'static,
{
    fn format_event(
        &self,
        ctx: &FmtContext<'_, S, N>,
        mut writer: format::Writer<'_>,
        event: &Event<'_>,
    ) -> std::fmt::Result {
        // Format values from the event's's metadata:
        let metadata = event.metadata();
        let level = *metadata.level();
        let ansi = log_ansi(self.colors, self.stdout_is_terminal, terminal_owned());
        let paint = |text: &str, style: fn(&str) -> ColoredString| {
            if ansi {
                style(text).to_string()
            } else {
                text.to_string()
            }
        };
        let level_name = level.to_string();

        #[cfg(not(target_arch = "wasm32"))]
        if level == Level::WARN && from_orchestrator(metadata) {
            // `output.warn`, which these replace
            let mut message = String::new();
            ctx.field_format()
                .format_fields(format::Writer::new(&mut message), event)?;
            return writer.write_str(&output_warn(&message, ansi, crate::native::terminal::EOL));
        }

        match level {
            Level::TRACE => {
                write!(
                    &mut writer,
                    "{} {}: ",
                    paint(&level_name, |t| t.bold().red()),
                    metadata.target()
                )?;
            }
            Level::DEBUG => {
                write!(
                    &mut writer,
                    "{} {}: ",
                    paint(&level_name, |t| t.bold().bright_blue()),
                    metadata.target()
                )?;
            }

            Level::WARN => {
                write!(
                    &mut writer,
                    "\n{} {} ",
                    paint(">", |t| t.yellow()),
                    paint("NX", |t| t.bold().yellow())
                )?;
            }
            Level::INFO => {
                // Match TypeScript logger format: inverse cyan "NX" prefix
                write!(
                    &mut writer,
                    "\n{} ",
                    paint(" NX ", |t| t.on_cyan().black().bold())
                )?;
            }
            Level::ERROR => {
                // Match TypeScript logger format: inverse red "ERROR" prefix
                write!(
                    &mut writer,
                    "\n{} ",
                    paint(" ERROR ", |t| t.on_red().white().bold())
                )?;
            }
        }

        // Format all the spans in the event's span context.
        if let Some(scope) = ctx.event_scope() {
            for span in scope.from_root() {
                write!(writer, "{}", span.name())?;

                // `FormattedFields` is a formatted representation of the span's
                // fields, which is stored in its extensions by the `fmt` layer's
                // `new_span` method. The fields will have been formatted
                // by the same field formatter that's provided to the event
                // formatter in the `FmtContext`.
                let ext = span.extensions();
                let fields = &ext
                    .get::<FormattedFields<N>>()
                    .expect("will never be `None`");

                // Skip formatting the fields if the span had no fields.
                if !fields.is_empty() {
                    write!(writer, "{{{}}}", paint(fields, |t| t.bold()))?;
                }
                write!(writer, ": ")?;
            }
        }

        // Write fields on the event
        ctx.field_format().format_fields(writer.by_ref(), event)?;

        if matches!(level, Level::INFO | Level::ERROR | Level::WARN) {
            writeln!(&mut writer)?;
        }

        writeln!(writer)
    }
}

/// Enable logging for the native module
/// By default, info level logs are shown. You can change log levels by setting the `NX_NATIVE_LOGGING` environment variable
/// Examples:
/// - `NX_NATIVE_LOGGING=trace|warn|debug|error|info` - enable all logs for all crates and modules
/// - `NX_NATIVE_LOGGING=off` - disable all logging
/// - `NX_NATIVE_LOGGING=nx=trace` - enable all logs for the `nx` (this) crate
/// - `NX_NATIVE_LOGGING=nx::native::tasks::hashing::hashers::hash_project_files=trace` - enable all logs for the `hash_project_files` module
/// - `NX_NATIVE_LOGGING=[{project_name=project}]` - enable logs that contain the project in its span
/// NX_NATIVE_FILE_LOGGING acts the same but logs to .nx/workspace-data/nx.log instead of stdout
///
/// Runs once when the native module is loaded, so nothing else has to call it.
#[module_init]
fn enable_logger() {
    crate::native::profiler::init();
    initialize_logger();
}

fn initialize_logger() {
    let stdout_is_terminal = std::io::stdout().is_terminal();
    let colors = color_supported(
        |name| env::var_os(name),
        // `args` panics on an argument that is not Unicode, which aborts here
        &env::args_os().collect::<Vec<_>>(),
        stdout_is_terminal,
    );
    // `colored` decides on its own otherwise; `NxLogFormatter` still gates it
    colored::control::set_override(colors);
    let stdout_layer = stdout_layer(colors, stdout_is_terminal, LogWriter)
        .with_filter(stdout_filter(env::var("NX_NATIVE_LOGGING").ok()));

    // The task runner cannot use the TUI without a terminal on stderr,
    // unless its explicit capability-check override is enabled. Avoid
    // formatting and buffering trace events for a UI that cannot be shown.
    let tui_layer = tui_logging_layer(
        std::io::stderr().is_terminal(),
        env::var("NX_TUI_SKIP_CAPABILITY_CHECK").ok().as_deref(),
    );
    let registry = tracing_subscriber::registry()
        .with(stdout_layer)
        .with(tui_layer);
    tui_logger::init_logger(tui_logger::LevelFilter::Trace).ok();

    if env::var("NX_NATIVE_FILE_LOGGING").is_err() {
        // File logging is not enabled
        registry.try_init().ok();
        return;
    }

    let log_dir = ".nx/workspace-data";

    if let Err(e) = create_dir_all(log_dir) {
        // Could not create the directory, so we will not log to file
        println!(
            "Logging to a file was not enabled because Nx could not create the {} directory for logging. Error: {}",
            log_dir, e
        );
        registry.try_init().ok();
        return;
    };

    let file_appender: RollingFileAppender =
        RollingFileAppender::new(Rotation::NEVER, log_dir, "nx.log");
    let file_layer = tracing_subscriber::fmt::layer()
        .with_writer(file_appender)
        .event_format(NxLogFormatter {
            colors: false,
            stdout_is_terminal: false,
        })
        .with_ansi(false)
        .with_filter(
            EnvFilter::try_from_env("NX_NATIVE_FILE_LOGGING")
                .unwrap_or_else(|_| EnvFilter::new("ERROR")),
        );

    registry.with(file_layer).try_init().ok();
}

fn stdout_layer<S, W>(
    colors: bool,
    stdout_is_terminal: bool,
    writer: W,
) -> tracing_subscriber::fmt::Layer<S, format::DefaultFields, NxLogFormatter, W>
where
    S: Subscriber + for<'a> LookupSpan<'a>,
    W: for<'a> MakeWriter<'a> + 'static,
{
    tracing_subscriber::fmt::layer()
        // Styles the fields, which `log_ansi` does not reach
        .with_ansi(colors && stdout_is_terminal)
        .with_writer(writer)
        .event_format(NxLogFormatter {
            colors,
            stdout_is_terminal,
        })
}

/// `NX_NATIVE_LOGGING`, but the orchestrator's info and above always pass:
/// they stand in for the `console` calls it ports, which nothing silences
fn stdout_filter<S>(directives: Option<String>) -> impl tracing_subscriber::layer::Filter<S> {
    use tracing_subscriber::filter::{FilterExt, filter_fn};
    let env = directives
        .and_then(|d| EnvFilter::try_new(d).ok())
        .unwrap_or_else(|| EnvFilter::new("nx::native=info"));
    filter_fn(|meta| *meta.level() <= Level::INFO && from_orchestrator(meta)).or(env)
}

/// stdout, or the terminal's ordered queue while a native orchestrator owns it
struct LogWriter;

enum LogWrite {
    Stdout(std::io::Stdout),
    #[cfg(not(target_arch = "wasm32"))]
    Queue {
        stderr: bool,
    },
    #[cfg(not(target_arch = "wasm32"))]
    Nowhere,
}

impl LogWriter {
    fn route(&self, _stderr: bool) -> LogWrite {
        #[cfg(not(target_arch = "wasm32"))]
        {
            use crate::native::terminal::{LogRoute, log_route};
            match log_route() {
                LogRoute::Stdout => {}
                LogRoute::Queue => return LogWrite::Queue { stderr: _stderr },
                LogRoute::Nowhere => return LogWrite::Nowhere,
            }
        }
        LogWrite::Stdout(std::io::stdout())
    }
}

impl<'a> MakeWriter<'a> for LogWriter {
    type Writer = LogWrite;

    fn make_writer(&'a self) -> LogWrite {
        self.route(false)
    }

    // The orchestrator's warnings and errors go to stderr in the queue, as the
    // `console.warn` and `console.error` calls they port write them
    fn make_writer_for(&'a self, meta: &tracing::Metadata<'_>) -> LogWrite {
        self.route(*meta.level() <= Level::WARN && from_orchestrator(meta))
    }
}

/// What `output.warn` writes: the first line is the title, the rest the body
#[cfg(not(target_arch = "wasm32"))]
fn output_warn(message: &str, ansi: bool, eol: &str) -> String {
    let (title, body) = match message.split_once('\n') {
        Some((title, body)) => (title, Some(body)),
        None => (message, None),
    };
    let title = crate::native::tasks::orchestrator::output::warn_title(title, ansi);
    let body = body.map_or(String::new(), |body| {
        format!("{eol}{}", body.replace('\n', eol))
    });
    format!("{eol}{title}{body}{eol}{eol}")
}

/// As JS's output while a native orchestrator owns the terminal, as stdout
/// allows otherwise: the daemon's stdout is daemon.log
fn log_ansi(colors: bool, stdout_is_terminal: bool, terminal_owned: bool) -> bool {
    colors && (stdout_is_terminal || terminal_owned)
}

fn terminal_owned() -> bool {
    #[cfg(not(target_arch = "wasm32"))]
    return !matches!(
        crate::native::terminal::log_route(),
        crate::native::terminal::LogRoute::Stdout
    );
    #[cfg(target_arch = "wasm32")]
    false
}

fn from_orchestrator(meta: &tracing::Metadata<'_>) -> bool {
    #[cfg(not(target_arch = "wasm32"))]
    return meta
        .target()
        .starts_with(crate::native::tasks::orchestrator::LOG_TARGET);
    #[cfg(target_arch = "wasm32")]
    {
        let _ = meta;
        false
    }
}

impl std::io::Write for LogWrite {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        match self {
            LogWrite::Stdout(out) => out.write(buf),
            #[cfg(not(target_arch = "wasm32"))]
            LogWrite::Queue { stderr } => {
                crate::native::terminal::send(vec![crate::native::terminal::Piece::Text {
                    text: buf.to_vec(),
                    stderr: *stderr,
                }]);
                Ok(buf.len())
            }
            #[cfg(not(target_arch = "wasm32"))]
            LogWrite::Nowhere => Ok(buf.len()),
        }
    }

    fn flush(&mut self) -> std::io::Result<()> {
        match self {
            LogWrite::Stdout(out) => out.flush(),
            #[cfg(not(target_arch = "wasm32"))]
            _ => Ok(()),
        }
    }
}

/// `picocolors`' `isColorSupported`, as JS's output decides colors
fn color_supported(
    var: impl Fn(&str) -> Option<std::ffi::OsString>,
    args: &[std::ffi::OsString],
    stdout_is_terminal: bool,
) -> bool {
    let has_arg = |flag: &str| args.iter().any(|a| a == flag);
    // picocolors 1.1 reads these as truthy: an empty value is unset
    let set = |name: &str| var(name).is_some_and(|v| !v.is_empty());
    !(set("NO_COLOR") || has_arg("--no-color"))
        && (set("FORCE_COLOR")
            || has_arg("--color")
            || cfg!(windows)
            || (stdout_is_terminal && var("TERM").is_none_or(|t| t != "dumb"))
            || set("CI"))
}

fn tui_logging_layer(
    stderr_is_terminal: bool,
    skip_capability_check: Option<&str>,
) -> Option<TuiTracingSubscriberLayer> {
    (stderr_is_terminal || skip_capability_check == Some("true"))
        .then_some(TuiTracingSubscriberLayer)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `Owner` counts are the process's: a TUI one hides other tests' logs
    #[cfg(not(target_arch = "wasm32"))]
    static OWNER: parking_lot::Mutex<()> = parking_lot::Mutex::new(());

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn a_native_orchestrator_s_logs_join_the_terminal_queue_or_the_tui_s_alone() {
        use crate::native::terminal::{Owner, Piece, capture};
        let _lock = OWNER.lock();
        let logged = |tui: bool| {
            capture::sent(|| {
                let _owner = Owner::new(tui);
                let layer = stdout_layer(false, false, LogWriter);
                tracing::subscriber::with_default(
                    tracing_subscriber::registry().with(layer),
                    || {
                        const ORCHESTRATOR: &str = "nx::native::tasks::orchestrator";
                        tracing::warn!(target: ORCHESTRATOR, "careful");
                        tracing::warn!(target: ORCHESTRATOR, "title\n\nbody");
                        tracing::info!(target: ORCHESTRATOR, "hi");
                        tracing::warn!(target: "nx::native::hasher", "elsewhere");
                    },
                );
            })
        };
        let text = |text: &str, stderr: bool| Piece::Text {
            text: text.as_bytes().to_vec(),
            stderr,
        };
        use crate::native::terminal::EOL;
        assert_eq!(
            logged(false),
            [
                // As `output.warn` writes them
                text(&format!("{EOL} NX   careful{EOL}{EOL}"), true),
                text(&format!("{EOL} NX   title{EOL}{EOL}body{EOL}{EOL}"), true),
                text("\n NX  hi\n\n", false),
                // Native warnings from elsewhere stay on stdout, as on master
                text("\n> NX elsewhere\n\n", false),
            ]
        );
        assert_eq!(logged(true), []);
    }

    #[test]
    fn native_logs_color_only_on_a_terminal_unless_an_orchestrator_owns_it() {
        // Such as the daemon's, with `CI` set
        assert!(!log_ansi(true, false, false));
        assert!(log_ansi(true, true, false));
        assert!(log_ansi(true, false, true));
        assert!(!log_ansi(false, true, true));
    }

    #[test]
    fn native_logs_style_their_fields_only_on_a_terminal() {
        let logged = |stdout_is_terminal: bool| {
            let file = tempfile::NamedTempFile::new().unwrap();
            let writer = std::sync::Mutex::new(file.reopen().unwrap());
            let layer = stdout_layer(true, stdout_is_terminal, writer);
            tracing::subscriber::with_default(tracing_subscriber::registry().with(layer), || {
                let _span = tracing::error_span!("request", id = 1).entered();
                tracing::error!(origin = "here", "failed");
            });
            std::fs::read_to_string(file.path()).unwrap()
        };
        // Such as the daemon's, with `CI` set
        let log = logged(false);
        assert!(log.contains("id=1"), "{log:?}");
        assert!(log.contains("failed origin=\"here\""), "{log:?}");
        assert!(!logged(true).contains("origin=\"here\""));
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn nx_native_logging_does_not_silence_the_orchestrator_s_messages() {
        use crate::native::terminal::{Owner, capture};
        let _lock = OWNER.lock();
        let sent = capture::sent(|| {
            let _owner = Owner::new(false);
            let layer = stdout_layer(false, false, LogWriter)
                .with_filter(stdout_filter(Some("false".into())));
            tracing::subscriber::with_default(tracing_subscriber::registry().with(layer), || {
                const ORCHESTRATOR: &str = "nx::native::tasks::orchestrator";
                tracing::info!(target: ORCHESTRATOR, "shown");
                tracing::debug!(target: ORCHESTRATOR, "debug");
                tracing::info!(target: "nx::native::hasher", "elsewhere");
            });
        });
        assert_eq!(sent.len(), 1, "{sent:?}");
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn an_orchestrator_warning_ends_its_lines_as_the_platform_does() {
        assert_eq!(
            output_warn("title\n\nline 1\nline 2", false, "\r\n"),
            "\r\n NX   title\r\n\r\nline 1\r\nline 2\r\n\r\n"
        );
        assert_eq!(output_warn("careful", false, "\n"), "\n NX   careful\n\n");
    }

    #[cfg(unix)]
    #[test]
    fn reads_flags_past_an_argument_that_is_not_unicode() {
        use std::os::unix::ffi::OsStringExt;
        let args = [
            std::ffi::OsString::from_vec(vec![0xff]),
            std::ffi::OsString::from("--no-color"),
        ];
        assert!(!color_supported(|_| None, &args, true));
    }

    #[test]
    fn colors_logs_as_picocolors_colors_output() {
        let colors = |vars: &[(&str, &str)], args: &[&str], terminal: bool| {
            let vars: Vec<(String, String)> = vars
                .iter()
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .collect();
            let args: Vec<std::ffi::OsString> = args.iter().map(|a| a.into()).collect();
            color_supported(
                |name| vars.iter().find(|(k, _)| k == name).map(|(_, v)| v.into()),
                &args,
                terminal,
            )
        };
        assert!(!colors(&[("NO_COLOR", "1")], &[], true));
        assert!(colors(&[("NO_COLOR", "")], &[], true));
        assert_eq!(colors(&[("FORCE_COLOR", "")], &[], false), cfg!(windows));
        assert_eq!(colors(&[("CI", "")], &[], false), cfg!(windows));
        assert!(!colors(
            &[("NO_COLOR", "1"), ("FORCE_COLOR", "1")],
            &[],
            true
        ));
        assert!(!colors(&[], &["--no-color"], true));
        // A non-empty value, even 0, as picocolors 1.1 reads it
        assert!(colors(&[("FORCE_COLOR", "0")], &[], false));
        assert!(colors(&[], &["--color"], false));
        assert!(colors(&[("CI", "true")], &[], false));
        assert_eq!(colors(&[("TERM", "dumb")], &[], true), cfg!(windows));
        assert!(colors(&[], &[], true));
        assert_eq!(colors(&[], &[], false), cfg!(windows));
    }

    #[test]
    fn filters_invisible_tui_traces_but_preserves_requested_logging() {
        // The event macros gate on `LevelFilter::current()`, the highest level
        // any live subscriber in the process asks for, so `tracing::enabled!`
        // would answer for whatever other tests are running. The subscriber's
        // own hint is what that gate is built from.
        fn trace_enabled(terminal: bool, override_value: Option<&str>, console: &str) -> bool {
            let subscriber = tracing_subscriber::registry()
                .with(
                    tracing_subscriber::fmt::layer()
                        .with_writer(std::io::sink)
                        .with_filter(EnvFilter::new(console)),
                )
                .with(tui_logging_layer(terminal, override_value));
            subscriber
                .max_level_hint()
                .is_none_or(|hint| hint >= tracing::level_filters::LevelFilter::TRACE)
        }
        assert!(!trace_enabled(false, None, "info"));
        assert!(!trace_enabled(false, Some("false"), "info"));
        assert!(trace_enabled(true, None, "info"));
        assert!(trace_enabled(false, Some("true"), "info"));
        // Console/file subscribers keep their own filters: explicitly
        // requesting trace still works when the TUI sink is absent.
        assert!(trace_enabled(false, None, "trace"));
    }
}
