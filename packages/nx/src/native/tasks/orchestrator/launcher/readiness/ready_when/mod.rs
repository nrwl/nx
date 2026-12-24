//! `readyWhen` resolution, ported from `tasks-runner/readiness/ready-when.ts`.
//! Users see its messages, so they match the TS byte for byte.
//!
//! - [`resolve`] is `resolveReadyWhen`. Without the producer's env (`None`), a
//!   value that reads `{env.X}` stays [`MaybeDeferred::Deferred`] in its written
//!   form, for the process that runs the producer to check.
//! - [`check`] is `checkReadyWhen`: the wait of a producer another process may run.
//! - [`normalize`] is `getReadyWhen` from its inputs: the env is known, and a
//!   command check gets that env plus `NX_TASK_OPTIONS`. For `nx:run-commands`
//!   the caller passes the env `processEnv` builds, or what building it threw.
//!
//! Config values arrive as JSON, so `undefined` and `null` both read as unset.

mod read;
mod startup_host;

use std::borrow::Cow;
use std::collections::HashMap;
use std::fmt;

use serde_json::Value;

use super::probes::ReadinessProbeConfig;
use crate::native::tasks::orchestrator::command_planning::tokens::{
    Scope, TokenError, parse_tokens, render_tokens,
};
use crate::native::tasks::orchestrator::task_env::read_env;
use crate::native::tui::utils::format_duration;
use nx_js_value::number_to_string;
use read::read_path;
pub use startup_host::resolve_startup_host;

pub const DEFAULT_READY_TIMEOUT: u32 = 600_000;
// Node timers take at most a signed 32-bit count of milliseconds
pub const MAX_DURATION: u32 = 2_147_483_647;
/// A command check reads the options its producer runs with from this variable
pub const TASK_OPTIONS_ENV: &str = "NX_TASK_OPTIONS";

const PROBE_KEYS: [&str; 5] = ["url", "port", "command", "logMatches", "signal"];

/// A target's `readyWhen`, as the project graph validated it. Values may
/// still hold placeholders
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReadyWhen {
    Url {
        url: String,
        timeout: Option<u32>,
        interval: Option<u32>,
    },
    Port {
        port: PortValue,
        host: Option<String>,
        timeout: Option<u32>,
        interval: Option<u32>,
    },
    Command {
        command: String,
        timeout: Option<u32>,
        interval: Option<u32>,
    },
    LogMatches {
        log_matches: Vec<String>,
        timeout: Option<u32>,
        interval: Option<u32>,
    },
    Signal {
        timeout: Option<u32>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PortValue {
    Number(u16),
    Text(String),
}

/// A task's `readyWhen`, or why it doesn't parse
pub type ReadyWhenConfig = Result<ReadyWhen, InvalidReadyWhen>;

impl ReadyWhen {
    /// `None` for a shape the project graph rejects. Other keys, such as an
    /// unresolved `"..."`, are ignored as JS ignores them
    pub fn parse(config: &Value) -> Option<Self> {
        let config = config.as_object()?;
        let get = |key: &str| config.get(key).filter(|value| !value.is_null());
        let text = |key: &str| match get(key)? {
            Value::String(text) if !text.is_empty() => Some(text.clone()),
            _ => None,
        };
        let duration_of = |key: &str| get(key).map(|value| duration(value).ok_or(())).transpose();
        let timeout = duration_of("timeout").ok()?;
        let interval = duration_of("interval").ok()?;
        let present: Vec<&str> = PROBE_KEYS
            .into_iter()
            .filter(|key| get(key).is_some())
            .collect();
        let &[kind] = present.as_slice() else {
            return None;
        };
        Some(match kind {
            "url" => Self::Url {
                url: text("url")?,
                timeout,
                interval,
            },
            "port" => Self::Port {
                port: match &config["port"] {
                    Value::String(port) => PortValue::Text(port.clone()),
                    port => {
                        let port = port.as_f64()?;
                        if port.fract() != 0.0 || !(0.0..=65535.0).contains(&port) {
                            return None;
                        }
                        PortValue::Number(port as u16)
                    }
                },
                host: match get("host") {
                    None => None,
                    Some(_) => Some(text("host")?),
                },
                timeout,
                interval,
            },
            "command" => Self::Command {
                command: text("command")?,
                timeout,
                interval,
            },
            "logMatches" => Self::LogMatches {
                log_matches: match &config["logMatches"] {
                    Value::Array(items) => items
                        .iter()
                        .map(|item| item.as_str().filter(|m| !m.is_empty()).map(String::from))
                        .collect::<Option<Vec<_>>>()
                        .filter(|matches| !matches.is_empty())?,
                    _ => vec![text("logMatches")?],
                },
                timeout,
                interval,
            },
            _ if config["signal"] == Value::Bool(true) && interval.is_none() => {
                Self::Signal { timeout }
            }
            _ => return None,
        })
    }

    /// `parse`, with an error naming the target
    pub fn parse_for(config: &Value, project: &str, target: &str) -> ReadyWhenConfig {
        Self::parse(config).ok_or_else(|| {
            InvalidReadyWhen(format!(
                "Target \"{target}\" in project \"{project}\" has an invalid \"readyWhen\"."
            ))
        })
    }

    fn timeout(&self) -> Option<u32> {
        match self {
            Self::Url { timeout, .. }
            | Self::Port { timeout, .. }
            | Self::Command { timeout, .. }
            | Self::LogMatches { timeout, .. }
            | Self::Signal { timeout } => *timeout,
        }
    }

    fn interval(&self) -> Option<u32> {
        match self {
            Self::Url { interval, .. }
            | Self::Port { interval, .. }
            | Self::Command { interval, .. }
            | Self::LogMatches { interval, .. } => *interval,
            Self::Signal { .. } => None,
        }
    }

    fn strings(&self) -> Vec<&str> {
        match self {
            Self::Url { url: text, .. } | Self::Command { command: text, .. } => vec![text],
            Self::Port { port, host, .. } => {
                let port = match port {
                    PortValue::Text(port) => Some(port.as_str()),
                    PortValue::Number(_) => None,
                };
                port.into_iter().chain(host.as_deref()).collect()
            }
            Self::LogMatches { log_matches, .. } => {
                log_matches.iter().map(String::as_str).collect()
            }
            Self::Signal { .. } => vec![],
        }
    }
}

/// What a `readyWhen` value reads its tokens from
#[derive(Debug, Clone)]
pub struct ReadyWhenData {
    pub workspace_root: String,
    pub project_root: String,
    pub project_name: String,
    /// The options the executor receives
    pub options: Value,
    /// `JSON.stringify(options)`, in JS's key order
    pub options_json: String,
}

/// `InvalidReadyWhenError`: `Task "x" has an invalid "readyWhen": <reason>.`
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{0}")]
pub struct InvalidReadyWhen(pub String);

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MaybeDeferred<T> {
    Known(T),
    /// Reads the producer's env, which is unknown here. Keeps its written form
    Deferred(String),
}

/// A port the server picks at startup, so there is nothing to probe and
/// waiters wait for the producer to start
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PickedPort {
    Zero,
    Auto,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ResolvedCheck {
    Url(MaybeDeferred<String>),
    Port {
        port: MaybeDeferred<u16>,
        host: Option<MaybeDeferred<String>>,
    },
    ServerPicksPort {
        port: PickedPort,
        host: Option<MaybeDeferred<String>>,
    },
    Command(MaybeDeferred<String>),
    LogMatches(Vec<MaybeDeferred<String>>),
    Signal,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Resolved {
    pub timeout_ms: u32,
    /// `None` leaves the probe's own default; always `None` for a signal
    pub interval_ms: Option<u32>,
    pub check: ResolvedCheck,
}

#[derive(Clone, PartialEq, Eq)]
pub enum ReadyCheck {
    Url(String),
    /// `host` as written: [`NormalizedReadyWhen::to_probe_config`] resolves `local-ip`
    Port {
        port: u16,
        host: Option<String>,
    },
    /// `env` is the command's whole environment
    Command {
        command: String,
        env: HashMap<String, String>,
    },
    LogMatches(Vec<String>),
    Signal,
}

/// Prints how many env vars a command has, never their values
impl std::fmt::Debug for ReadyCheck {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Url(url) => f.debug_tuple("Url").field(url).finish(),
            Self::Port { port, host } => f
                .debug_struct("Port")
                .field("port", port)
                .field("host", host)
                .finish(),
            Self::Command { command, env } => f
                .debug_struct("Command")
                .field("command", command)
                .field("env", &format_args!("{} vars", env.len()))
                .finish(),
            Self::LogMatches(patterns) => f.debug_tuple("LogMatches").field(patterns).finish(),
            Self::Signal => f.write_str("Signal"),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NormalizedReadyWhen {
    pub timeout_ms: u32,
    pub interval_ms: Option<u32>,
    pub check: ReadyCheck,
}

/// What a process that doesn't run the producer waits on
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReadyWhenWait {
    pub timeout_ms: u32,
    pub description: String,
}

#[cfg(test)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NotReadyReason {
    Exited,
    WasStopped,
}

pub fn resolve(
    config: &ReadyWhenConfig,
    task_id: &str,
    data: &ReadyWhenData,
    env: Option<&HashMap<String, String>>,
) -> Result<Resolved, InvalidReadyWhen> {
    let env = env.map_or(Env::Unknown, Env::Known);
    resolve_in(config, task_id, data, env).map_err(|e| match e {
        NormalizeError::Invalid(e) => e,
        NormalizeError::Env(_) => {
            unreachable!("only a built env fails to read, and callers pass none")
        }
    })
}

/// The producer's env as [`resolve_in`] reads it
#[derive(Clone, Copy)]
enum Env<'a> {
    /// Only the process that runs the producer knows it
    Unknown,
    Known(&'a HashMap<String, String>),
    /// What building it threw, which JS throws at its first read
    Failed(&'a str),
}

fn resolve_in(
    config: &ReadyWhenConfig,
    task_id: &str,
    data: &ReadyWhenData,
    env: Env,
) -> Result<Resolved, NormalizeError> {
    let config = config
        .as_ref()
        .map_err(|e| NormalizeError::Invalid(e.clone()))?;
    let resolver = Resolver { task_id, data, env };
    let invalid = |reason: &str| NormalizeError::Invalid(resolver.invalid(reason));
    let check = match config {
        ReadyWhen::Url { url, .. } => match resolver.resolve(url, Field::Plain)? {
            Rendered::Deferred(written) => ResolvedCheck::Url(MaybeDeferred::Deferred(written)),
            Rendered::Text(url) if is_http_url(&url) => {
                ResolvedCheck::Url(MaybeDeferred::Known(url))
            }
            _ => return Err(invalid("\"url\" must be an http or https URL")),
        },
        ReadyWhen::Port { port, host, .. } => {
            let port = match port {
                PortValue::Number(port) => Port::number(f64::from(*port)),
                PortValue::Text(port) => {
                    match resolver.resolve_without_braces(port, "port", Field::Port)? {
                        Rendered::Deferred(written) => Some(Port::Deferred(written)),
                        Rendered::Text(port)
                            if !port.is_empty() && port.bytes().all(|b| b.is_ascii_digit()) =>
                        {
                            port.parse().ok().and_then(Port::number)
                        }
                        Rendered::Text(port) if port == "auto" => {
                            Some(Port::Picked(PickedPort::Auto))
                        }
                        Rendered::Text(_) => None,
                    }
                }
            }
            .ok_or_else(|| invalid("\"port\" must be an integer from 0 to 65535, or \"auto\""))?;
            let host = match host {
                None => None,
                Some(host) => match resolver.resolve_without_braces(host, "host", Field::Host)? {
                    Rendered::Deferred(written) => Some(MaybeDeferred::Deferred(written)),
                    Rendered::Text(host) if !host.is_empty() => Some(MaybeDeferred::Known(host)),
                    Rendered::Text(_) => {
                        return Err(invalid("\"host\" must be a non-empty string"));
                    }
                },
            };
            match port {
                Port::Picked(port) => ResolvedCheck::ServerPicksPort { port, host },
                Port::Number(port) => ResolvedCheck::Port {
                    port: MaybeDeferred::Known(port),
                    host,
                },
                Port::Deferred(written) => ResolvedCheck::Port {
                    port: MaybeDeferred::Deferred(written),
                    host,
                },
            }
        }
        ReadyWhen::Command { command, .. } => match resolver.resolve(command, Field::Plain)? {
            Rendered::Deferred(written) => ResolvedCheck::Command(MaybeDeferred::Deferred(written)),
            Rendered::Text(command) if !command.is_empty() => {
                ResolvedCheck::Command(MaybeDeferred::Known(command))
            }
            _ => return Err(invalid("\"command\" must be a non-empty string")),
        },
        ReadyWhen::LogMatches { log_matches, .. } => {
            // Every value resolves before any is checked, as the TS `map` does
            let rendered = log_matches
                .iter()
                .map(|value| resolver.resolve(value, Field::Plain))
                .collect::<Result<Vec<_>, _>>()?;
            let matches = rendered
                .into_iter()
                .map(|rendered| match rendered {
                    Rendered::Deferred(written) => Some(MaybeDeferred::Deferred(written)),
                    Rendered::Text(text) if !text.is_empty() => Some(MaybeDeferred::Known(text)),
                    _ => None,
                })
                .collect::<Option<Vec<_>>>()
                .filter(|matches| !matches.is_empty())
                .ok_or_else(|| {
                    invalid("\"logMatches\" must be a non-empty string or an array of them")
                })?;
            ResolvedCheck::LogMatches(matches)
        }
        ReadyWhen::Signal { .. } => ResolvedCheck::Signal,
    };
    Ok(Resolved {
        timeout_ms: config.timeout().unwrap_or(DEFAULT_READY_TIMEOUT),
        interval_ms: config.interval(),
        check,
    })
}

/// `checkReadyWhen`: checks every value that doesn't read the producer's env
pub fn check(
    config: &ReadyWhenConfig,
    task_id: &str,
    data: &ReadyWhenData,
) -> Result<ReadyWhenWait, InvalidReadyWhen> {
    let resolved = resolve(config, task_id, data, None)?;
    Ok(ReadyWhenWait {
        timeout_ms: resolved.timeout_ms,
        description: resolved.description(),
    })
}

/// Why [`normalize`] gives no probe
#[derive(Debug, PartialEq)]
pub enum NormalizeError {
    Invalid(InvalidReadyWhen),
    /// What building the env threw, or why a name in it cannot be read
    Env(String),
}

/// The probe of a producer started with `env`; `None` when the server picks
/// its port. An `env` that failed to build fails where JS's lazy `env()`
/// first runs: at the first value that reads it, or for a command check.
pub fn normalize(
    config: &ReadyWhenConfig,
    task_id: &str,
    data: &ReadyWhenData,
    env: Result<&HashMap<String, String>, &str>,
) -> Result<Option<NormalizedReadyWhen>, NormalizeError> {
    let read = match env {
        Ok(env) => Env::Known(env),
        Err(e) => Env::Failed(e),
    };
    let Resolved {
        timeout_ms,
        interval_ms,
        check,
    } = resolve_in(config, task_id, data, read)?;
    let unread = HashMap::new();
    let env = match env {
        Ok(env) => env,
        // `getReadyWhen` builds a command check's env
        Err(e) if matches!(check, ResolvedCheck::Command(_)) => {
            return Err(NormalizeError::Env(e.to_string()));
        }
        Err(_) => &unread,
    };
    let check = match check {
        ResolvedCheck::ServerPicksPort { .. } => return Ok(None),
        ResolvedCheck::Url(url) => ReadyCheck::Url(url.known()),
        ResolvedCheck::Port { port, host } => ReadyCheck::Port {
            port: port.known(),
            host: host.map(MaybeDeferred::known),
        },
        ResolvedCheck::Command(command) => {
            let mut env = env.clone();
            env.insert(TASK_OPTIONS_ENV.to_string(), data.options_json.clone());
            ReadyCheck::Command {
                command: command.known(),
                env,
            }
        }
        ResolvedCheck::LogMatches(matches) => {
            ReadyCheck::LogMatches(matches.into_iter().map(MaybeDeferred::known).collect())
        }
        ResolvedCheck::Signal => ReadyCheck::Signal,
    };
    Ok(Some(NormalizedReadyWhen {
        timeout_ms,
        interval_ms,
        check,
    }))
}

/// `mayReportReadyUrl`: only a signal check reports a URL
pub fn may_report_ready_url(ready_when: Option<&ReadyWhenConfig>) -> bool {
    matches!(ready_when, Some(Ok(ReadyWhen::Signal { .. })))
}

/// `readinessTimeoutError`'s message
pub fn timeout_message(task_id: &str, timeout_ms: u32, description: &str) -> String {
    let longer = timeout_ms.saturating_mul(2).min(MAX_DURATION);
    format!(
        "Task \"{task_id}\" did not become ready within {} (readyWhen: {description}). \
         If it needs longer, set \"timeout\": {longer} in the target's \"readyWhen\", as {{ \"...\": true, \"timeout\": {longer} }} to keep an inferred check. \
         To change the check, set \"readyWhen\" on the target or in \"targetDefaults\" in nx.json, or set it to null to turn it off.",
        format_duration(f64::from(timeout_ms))
    )
}

#[cfg(test)]
/// `notReadyError`'s message
pub fn not_ready_message(task_id: &str, reason: NotReadyReason) -> String {
    let reason = match reason {
        NotReadyReason::Exited => "exited",
        NotReadyReason::WasStopped => "was stopped",
    };
    format!("Task \"{task_id}\" {reason} before it became ready.")
}

#[cfg(test)]
/// `ProducerFailedError`'s message: the row carries only the status
pub fn producer_failed_message(task_id: &str) -> String {
    format!("Task \"{task_id}\" failed its readiness check in the process that started it.")
}

impl Resolved {
    /// `describeReadyWhen`
    pub fn description(&self) -> String {
        match &self.check {
            ResolvedCheck::Url(url) => format!("url {url}"),
            ResolvedCheck::Port { port, host } => describe_port(port, host.as_ref()),
            ResolvedCheck::ServerPicksPort { port, host } => describe_port(port, host.as_ref()),
            ResolvedCheck::Command(command) => format!("command \"{command}\""),
            ResolvedCheck::LogMatches(matches) => describe_log_matches(matches),
            ResolvedCheck::Signal => "signal".to_string(),
        }
    }
}

impl NormalizedReadyWhen {
    /// `describeReadyWhen`
    pub fn description(&self) -> String {
        match &self.check {
            ReadyCheck::Url(url) => format!("url {url}"),
            ReadyCheck::Port { port, host } => describe_port(port, host.as_ref()),
            ReadyCheck::Command { command, .. } => format!("command \"{command}\""),
            ReadyCheck::LogMatches(matches) => describe_log_matches(matches),
            ReadyCheck::Signal => "signal".to_string(),
        }
    }

    pub fn timeout_message(&self, task_id: &str) -> String {
        timeout_message(task_id, self.timeout_ms, &self.description())
    }

    /// The url, port or command probe; `None` for `logMatches` and `signal`,
    /// which the orchestrator checks itself
    pub fn to_probe_config(&self) -> Option<ReadinessProbeConfig> {
        let probe = ReadinessProbeConfig {
            url: None,
            port: None,
            host: None,
            command: None,
            env: None,
            timeout: self.timeout_ms,
            interval: self.interval_ms,
        };
        Some(match &self.check {
            ReadyCheck::Url(url) => ReadinessProbeConfig {
                url: Some(url.clone()),
                ..probe
            },
            ReadyCheck::Port { port, host } => ReadinessProbeConfig {
                port: Some(u32::from(*port)),
                host: resolve_startup_host(host.as_deref()),
                ..probe
            },
            ReadyCheck::Command { command, env } => ReadinessProbeConfig {
                command: Some(command.clone()),
                env: Some(env.clone()),
                ..probe
            },
            ReadyCheck::LogMatches(_) | ReadyCheck::Signal => return None,
        })
    }
}

impl ReadyWhenWait {
    pub fn timeout_message(&self, task_id: &str) -> String {
        timeout_message(task_id, self.timeout_ms, &self.description)
    }
}

impl<T> MaybeDeferred<T> {
    // Only a resolution without the producer's env defers a value
    fn known(self) -> T {
        match self {
            Self::Known(value) => value,
            Self::Deferred(written) => {
                unreachable!("\"{written}\" was deferred with the env known")
            }
        }
    }
}

impl<T: fmt::Display> fmt::Display for MaybeDeferred<T> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Known(value) => value.fmt(f),
            Self::Deferred(written) => f.write_str(written),
        }
    }
}

impl fmt::Display for PickedPort {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::Zero => "0",
            Self::Auto => "auto",
        })
    }
}

fn describe_port(port: &dyn fmt::Display, host: Option<&impl fmt::Display>) -> String {
    match host {
        Some(host) => format!("port {host}:{port}"),
        None => format!("port {port}"),
    }
}

fn describe_log_matches(matches: &[impl fmt::Display]) -> String {
    let quoted: Vec<String> = matches.iter().map(|m| format!("\"{m}\"")).collect();
    format!("logMatches {}", quoted.join(", "))
}

enum Port {
    Number(u16),
    Picked(PickedPort),
    Deferred(String),
}

impl Port {
    fn number(port: f64) -> Option<Self> {
        if port == 0.0 {
            Some(Self::Picked(PickedPort::Zero))
        } else if port.fract() == 0.0 && (1.0..=65535.0).contains(&port) {
            Some(Self::Number(port as u16))
        } else {
            None
        }
    }
}

// `Number.isInteger(value) && value >= 1 && value <= MAX_DURATION`
fn duration(value: &Value) -> Option<u32> {
    let value = value.as_f64()?;
    (value.fract() == 0.0 && (1.0..=f64::from(MAX_DURATION)).contains(&value))
        .then_some(value as u32)
}

// `URL.canParse` with an http or https protocol. The url crate parses by the
// same WHATWG URL standard as Node
fn is_http_url(value: &str) -> bool {
    reqwest::Url::parse(value).is_ok_and(|url| matches!(url.scheme(), "http" | "https"))
}

/// A value once its tokens resolve
enum Rendered {
    Text(String),
    Deferred(String),
}

#[derive(Clone, Copy)]
enum Field {
    Plain,
    // A flag passed without a value parses as `true`, and no host or port is a boolean
    Host,
    // The Rspack dev server reads an empty port option as 0. An empty env var stays unset
    Port,
}

struct Resolver<'a> {
    task_id: &'a str,
    data: &'a ReadyWhenData,
    env: Env<'a>,
}

impl Resolver<'_> {
    fn invalid(&self, reason: &str) -> InvalidReadyWhen {
        InvalidReadyWhen(format!(
            "Task \"{}\" has an invalid \"readyWhen\": {reason}.",
            self.task_id
        ))
    }

    fn resolve(&self, written: &str, field: Field) -> Result<Rendered, NormalizeError> {
        let scope = ReadyWhenScope {
            resolver: self,
            field,
        };
        let nodes = parse_tokens(written, &scope)
            .map_err(|reason| NormalizeError::Invalid(self.invalid(&reason.to_string())))?;
        match render_tokens(&nodes, &scope) {
            Ok(text) => Ok(Rendered::Text(text)),
            Err(RenderError::EnvUnknown) => Ok(Rendered::Deferred(written.to_string())),
            Err(RenderError::EnvFailed(error)) => Err(NormalizeError::Env(error)),
            Err(RenderError::Invalid(error)) => Err(NormalizeError::Invalid(error)),
        }
    }

    // Braces are never valid in a host or port once resolved, so a leftover is
    // a typo. A url keeps them: they are legal in its path and query.
    fn resolve_without_braces(
        &self,
        written: &str,
        key: &str,
        field: Field,
    ) -> Result<Rendered, NormalizeError> {
        let rendered = self.resolve(written, field)?;
        if let Rendered::Text(text) = &rendered
            && text.contains(['{', '}'])
        {
            let reason = format!("\"{key}\" contains an unknown placeholder");
            return Err(NormalizeError::Invalid(self.invalid(&reason)));
        }
        Ok(rendered)
    }
}

enum RenderError {
    Invalid(InvalidReadyWhen),
    EnvUnknown,
    EnvFailed(String),
}

// `options` and `env` are tokens only with a path, so shell text such as
// `${options}` stays as written
fn is_token(name: &str, path: Option<&str>) -> bool {
    match path {
        None => matches!(name, "workspaceRoot" | "projectRoot" | "projectName"),
        Some(_) => matches!(name, "options" | "env"),
    }
}

/// Whether a string in the config nests fallbacks deeper than Rust parses,
/// where JS may still resolve them
pub fn nests_too_deep(config: &ReadyWhenConfig) -> bool {
    struct Names;
    impl Scope for Names {
        type Error = std::convert::Infallible;
        fn is_token(&self, name: &str, path: Option<&str>) -> bool {
            is_token(name, path)
        }
        fn text(&self, _: &str, _: Option<&str>, _: &str) -> Result<Option<String>, Self::Error> {
            Ok(None)
        }
        fn no_value(&self, _: &str) -> Result<String, Self::Error> {
            Ok(String::new())
        }
    }
    config.as_ref().is_ok_and(|config| {
        config
            .strings()
            .into_iter()
            .any(|text| matches!(parse_tokens(text, &Names), Err(TokenError::TooDeep)))
    })
}

struct ReadyWhenScope<'a> {
    resolver: &'a Resolver<'a>,
    field: Field,
}

impl Scope for ReadyWhenScope<'_> {
    type Error = RenderError;

    fn is_token(&self, name: &str, path: Option<&str>) -> bool {
        is_token(name, path)
    }

    fn text(
        &self,
        name: &str,
        path: Option<&str>,
        token: &str,
    ) -> Result<Option<String>, RenderError> {
        let value = match (name, path) {
            ("env", Some(path)) => self
                .read_env(path)?
                .map(|value| Cow::Owned(Value::String(value.to_string()))),
            _ => self.read(name, path),
        };
        match value {
            Some(value)
                if !matches!(&*value, Value::Null)
                    && value.as_str() != Some("")
                    && !self.is_unset(&value) =>
            {
                self.to_text(&value, token).map(Some)
            }
            _ => Ok(None),
        }
    }

    fn no_value(&self, token: &str) -> Result<String, RenderError> {
        Err(RenderError::Invalid(
            self.resolver.invalid(&format!("\"{token}\" has no value")),
        ))
    }
}

impl ReadyWhenScope<'_> {
    fn read(&self, name: &str, path: Option<&str>) -> Option<Cow<'_, Value>> {
        let data = self.resolver.data;
        let text = |value: &str| Some(Cow::Owned(Value::String(value.to_string())));
        let value = match name {
            "options" => read_path(&data.options, path),
            _ if path.is_some() => None,
            "workspaceRoot" => text(&data.workspace_root),
            "projectRoot" => text(&data.project_root),
            "projectName" => text(&data.project_name),
            _ => None,
        };
        match (self.field, value) {
            (Field::Port, Some(value)) if value.as_str() == Some("") => {
                Some(Cow::Owned(Value::from(0)))
            }
            (_, value) => value,
        }
    }

    fn read_env(&self, name: &str) -> Result<Option<&str>, RenderError> {
        match self.resolver.env {
            Env::Unknown => Err(RenderError::EnvUnknown),
            Env::Failed(error) => Err(RenderError::EnvFailed(error.to_string())),
            Env::Known(env) => read_env(env, name, cfg!(windows))
                .map(|value| value.map(String::as_str))
                .map_err(RenderError::EnvFailed),
        }
    }

    /// Whether a value counts as unset, as missing, `null` and `""` always do
    fn is_unset(&self, value: &Value) -> bool {
        !matches!(self.field, Field::Plain) && value.is_boolean()
    }

    fn to_text(&self, value: &Value, token: &str) -> Result<String, RenderError> {
        match value {
            Value::String(text) => Ok(text.clone()),
            Value::Number(n) => Ok(number_to_string(n.as_f64().unwrap_or(f64::NAN))),
            Value::Bool(b) => Ok(b.to_string()),
            _ => Err(RenderError::Invalid(
                self.resolver
                    .invalid(&format!("\"{token}\" is not a string or a number")),
            )),
        }
    }
}

#[cfg(test)]
mod tests;
