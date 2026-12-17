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
mod tests {
    use super::*;
    use serde_json::json;

    const TASK: &str = "app:serve";

    #[test]
    fn writes_the_timeout_messages_js_does() {
        #[derive(serde::Deserialize)]
        struct Case {
            timeout: u32,
            description: String,
            message: String,
        }
        // `ready-when.spec.ts` writes these from `readinessTimeoutError`
        let cases: Vec<Case> =
            serde_json::from_str(include_str!("../fixtures/readiness-timeouts.json")).unwrap();
        for case in cases {
            assert_eq!(
                timeout_message("app:serve", case.timeout, &case.description),
                case.message
            );
        }
    }

    #[test]
    fn a_command_check_s_debug_hides_its_env() {
        let check = ReadyCheck::Command {
            command: "curl".into(),
            env: HashMap::from([("TOKEN".to_string(), "secret".to_string())]),
        };
        assert_eq!(
            format!("{check:?}"),
            r#"Command { command: "curl", env: 1 vars }"#
        );
    }

    #[test]
    fn only_a_signal_check_may_report_a_url() {
        let reports = |value: Value| may_report_ready_url(Some(&config(&value)));
        assert!(reports(json!({ "signal": true })));
        assert!(reports(json!({ "url": null, "signal": true })));
        assert!(!reports(json!({ "port": 1, "signal": true })));
        assert!(!reports(json!({ "logMatches": ["x"] })));
        assert!(!reports(json!({})));
        assert!(!reports(json!(["signal"])));
        assert!(!reports(Value::Null));
        assert!(!may_report_ready_url(None));
    }

    fn config(value: &Value) -> ReadyWhenConfig {
        ReadyWhen::parse_for(value, "app", "serve")
    }

    #[test]
    fn parses_each_probe_kind() {
        let parse = |value: Value| ReadyWhen::parse(&value).unwrap();
        assert_eq!(
            parse(json!({ "url": "http://localhost:{options.port}", "timeout": 5, "interval": 2 })),
            ReadyWhen::Url {
                url: "http://localhost:{options.port}".into(),
                timeout: Some(5),
                interval: Some(2),
            }
        );
        assert_eq!(
            parse(json!({ "port": 4200.0, "host": "h" })),
            ReadyWhen::Port {
                port: PortValue::Number(4200),
                host: Some("h".into()),
                timeout: None,
                interval: None,
            }
        );
        assert_eq!(
            parse(json!({ "port": "auto", "host": null })),
            ReadyWhen::Port {
                port: PortValue::Text("auto".into()),
                host: None,
                timeout: None,
                interval: None,
            }
        );
        assert_eq!(
            parse(json!({ "command": "check", "interval": 10 })),
            ReadyWhen::Command {
                command: "check".into(),
                timeout: None,
                interval: Some(10),
            }
        );
        assert_eq!(
            parse(json!({ "logMatches": "ready" })),
            ReadyWhen::LogMatches {
                log_matches: vec!["ready".into()],
                timeout: None,
                interval: None,
            }
        );
        assert_eq!(
            parse(json!({ "logMatches": ["a", "b"] })),
            ReadyWhen::LogMatches {
                log_matches: vec!["a".into(), "b".into()],
                timeout: None,
                interval: None,
            }
        );
        // An unresolved spread is ignored, as JS ignores it
        assert_eq!(
            parse(json!({ "...": true, "signal": true, "timeout": 9, "url": null })),
            ReadyWhen::Signal { timeout: Some(9) }
        );
    }

    #[test]
    fn rejects_a_shape_the_project_graph_rejects() {
        for value in [
            json!("ready on"),
            json!(null),
            json!({}),
            json!([]),
            json!({ "...": true }),
            json!({ "url": "http://x", "port": 1 }),
            json!({ "url": 4200 }),
            json!({ "url": "" }),
            json!({ "port": 70000 }),
            json!({ "port": 80.5 }),
            json!({ "port": -1 }),
            json!({ "port": true }),
            json!({ "port": 80, "host": "" }),
            json!({ "port": 80, "host": 1 }),
            json!({ "command": "" }),
            json!({ "logMatches": [] }),
            json!({ "logMatches": ["a", ""] }),
            json!({ "logMatches": [5, "{options.prot}"] }),
            json!({ "port": 80, "timeout": 0 }),
            json!({ "port": 80, "timeout": 2_147_483_648u64 }),
            json!({ "port": 80, "timeout": "5" }),
            json!({ "port": 80, "interval": 1.5 }),
            json!({ "signal": false }),
            json!({ "signal": true, "interval": 10 }),
            json!({ "signal": true, "port": 1 }),
        ] {
            assert_eq!(ReadyWhen::parse(&value), None, "{value}");
        }
        assert_eq!(
            normalize_with(json!({ "port": true }), &data(), &[]),
            Err(InvalidReadyWhen(
                "Target \"serve\" in project \"app\" has an invalid \"readyWhen\".".into()
            ))
        );
    }

    fn data_with(options: Value) -> ReadyWhenData {
        ReadyWhenData {
            workspace_root: "/workspace".to_string(),
            project_root: "apps/app".to_string(),
            project_name: "app".to_string(),
            options_json: options.to_string(),
            options,
        }
    }

    fn data() -> ReadyWhenData {
        data_with(json!({
            "port": 4200,
            "host": "dev.local",
            "server": { "port": 0 },
            "hmrPort": "auto",
        }))
    }

    fn env(vars: &[(&str, &str)]) -> HashMap<String, String> {
        vars.iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect()
    }

    fn normalize_with(
        value: Value,
        data: &ReadyWhenData,
        vars: &[(&str, &str)],
    ) -> Result<Option<NormalizedReadyWhen>, InvalidReadyWhen> {
        normalize(&config(&value), TASK, data, Ok(&env(vars))).map_err(|e| match e {
            NormalizeError::Invalid(e) => e,
            NormalizeError::Env(e) => panic!("{e}"),
        })
    }

    #[test]
    fn normalizes_with_an_env_that_failed_to_build_until_its_first_read() {
        let data = data();
        let failed = |value: Value| normalize(&config(&value), TASK, &data, Err("ENOENT"));
        let env_error = Err(NormalizeError::Env("ENOENT".into()));
        assert!(matches!(failed(json!({ "port": 3000 })), Ok(Some(_))));
        assert!(matches!(failed(json!({ "port": 0 })), Ok(None)));
        assert!(matches!(
            failed(json!({ "port": 3000, "host": "" })),
            Err(NormalizeError::Invalid(_))
        ));
        assert_eq!(failed(json!({ "command": "true" })), env_error);
        for config in [
            json!({ "url": "http://localhost:{env.PORT}" }),
            json!({ "port": "{env.PORT}" }),
            json!({ "port": 3000, "host": "{env.HOST}" }),
            json!({ "port": 0, "host": "{env.HOST}" }),
            json!({ "logMatches": ["{env.A}"] }),
        ] {
            assert_eq!(failed(config.clone()), env_error, "{config}");
        }
    }

    fn normalized(config: Value) -> NormalizedReadyWhen {
        normalize_with(config, &data(), &[]).unwrap().unwrap()
    }

    fn invalid(reason: &str) -> InvalidReadyWhen {
        InvalidReadyWhen(format!(
            "Task \"app:serve\" has an invalid \"readyWhen\": {reason}."
        ))
    }

    fn check_of(value: Value) -> Result<ReadyWhenWait, InvalidReadyWhen> {
        check(&config(&value), TASK, &data_with(json!({ "port": 4200 })))
    }

    fn wait(timeout_ms: u32, description: &str) -> ReadyWhenWait {
        ReadyWhenWait {
            timeout_ms,
            description: description.to_string(),
        }
    }

    #[test]
    fn prints_a_number_as_js_does() {
        let data = data_with(json!({ "n": 1658206780088562.2 }));
        let url = normalize_with(json!({ "url": "http://h/{options.n}" }), &data, &[]);
        assert_eq!(
            url.unwrap().unwrap().check,
            ReadyCheck::Url("http://h/1658206780088562.2".to_string())
        );
    }

    #[test]
    fn fails_on_fallbacks_nested_deeper_than_its_stack() {
        let deep = "{options.unset ?? ".repeat(5000) + "4200" + &"}".repeat(5000);
        assert_eq!(
            check_of(json!({ "port": deep.clone() })),
            Err(invalid("Fallbacks nest too deep"))
        );
        assert!(nests_too_deep(&config(&json!({ "command": deep }))));
        let shallow = "{options.unset ?? ".repeat(64) + "4200" + &"}".repeat(64);
        assert!(!nests_too_deep(&config(
            &json!({ "port": shallow.clone() })
        )));
        // Half of the orchestrator thread's stack
        let resolved = std::thread::Builder::new()
            .stack_size(1024 * 1024)
            .spawn(move || check_of(json!({ "port": shallow })))
            .unwrap()
            .join()
            .unwrap();
        assert_eq!(resolved, Ok(wait(600_000, "port 4200")));
    }

    #[test]
    fn keeps_the_knobs_and_fills_in_the_default_timeout() {
        assert_eq!(
            normalized(json!({ "url": "http://localhost:4200", "timeout": 5, "interval": 2 })),
            NormalizedReadyWhen {
                timeout_ms: 5,
                interval_ms: Some(2),
                check: ReadyCheck::Url("http://localhost:4200".to_string()),
            }
        );
        assert_eq!(
            normalized(json!({ "port": 3000 })),
            NormalizedReadyWhen {
                timeout_ms: 600_000,
                interval_ms: None,
                check: ReadyCheck::Port {
                    port: 3000,
                    host: None
                },
            }
        );
        assert_eq!(
            normalized(json!({ "port": 3000, "host": "localhost" })).check,
            ReadyCheck::Port {
                port: 3000,
                host: Some("localhost".to_string())
            }
        );
        assert_eq!(
            normalized(json!({ "logMatches": "a" })).check,
            ReadyCheck::LogMatches(vec!["a".to_string()])
        );
        // JSON may carry an integer as a float
        assert_eq!(
            normalized(json!({ "port": 80, "timeout": 5.0 })).timeout_ms,
            5
        );
    }

    #[test]
    fn resolves_placeholders_and_leaves_other_braces_alone() {
        assert_eq!(
            normalized(json!({
                "url": "http://{options.host}:{options.port}/graphql?query={__typename}"
            }))
            .check,
            ReadyCheck::Url("http://dev.local:4200/graphql?query={__typename}".to_string())
        );
        assert_eq!(
            normalized(json!({ "port": "{options.port}", "host": "{options.host}" })).check,
            ReadyCheck::Port {
                port: 4200,
                host: Some("dev.local".to_string())
            }
        );
        let command = |config| match normalized(config).check {
            ReadyCheck::Command { command, .. } => command,
            other => panic!("not a command: {other:?}"),
        };
        assert_eq!(
            command(json!({
                "command": "docker inspect --format='{{.State.Health.Status}}' {projectName}-db && test -f {workspaceRoot}/{projectRoot}/${MARKER:-ready}"
            })),
            "docker inspect --format='{{.State.Health.Status}}' app-db && test -f /workspace/apps/app/${MARKER:-ready}"
        );
        assert_eq!(
            normalized(json!({ "logMatches": ["listening on {options.server.port}", "{ready}"] }))
                .check,
            ReadyCheck::LogMatches(vec!["listening on 0".to_string(), "{ready}".to_string()])
        );
        assert_eq!(
            command(json!({ "command": "test \"${options}\" = ready || {projectName.x}" })),
            "test \"${options}\" = ready || {projectName.x}"
        );
        assert_eq!(
            command(json!({ "command": "glob {env.ts,env.d.ts} {a,{projectRoot}}" })),
            "glob {env.ts,env.d.ts} {a,apps/app}"
        );
    }

    #[test]
    fn resolves_the_fallbacks() {
        let data = data_with(json!({
            "port": 4200,
            "host": "dev.local",
            "empty": "",
            "zero": 0,
            "no": false,
            "list": ["a", "b"],
        }));
        let vars = [
            ("READY_PORT", "5000"),
            ("READY_EMPTY", ""),
            ("APP.HTTP-PORT", "5001"),
            ("ProgramFiles(x86)", "5002"),
        ];
        for (tokens, url) in [
            ("{options.port ?? env.READY_PORT ?? 3000}", "http://h/4200"),
            ("{options.unset ?? env.READY_PORT ?? 3000}", "http://h/5000"),
            (
                "{options.empty ?? env.READY_EMPTY ?? 3000}",
                "http://h/3000",
            ),
            (
                "{options.unset ?? env.APP.HTTP-PORT ?? 3000}",
                "http://h/5001",
            ),
            (
                "{options.unset ?? env.ProgramFiles(x86) ?? 3000}",
                "http://h/5002",
            ),
            (
                "{options.zero ?? 1}/{options.no ?? true}",
                "http://h/0/false",
            ),
            ("{options.constructor ?? 3000}", "http://h/3000"),
            ("{options.unset ?? env.toString ?? 3000}", "http://h/3000"),
            (
                "{options.unset ?? {projectName}/{options.port}}",
                "http://h/app/4200",
            ),
            ("{ options.port }", "http://h/4200"),
            (
                "{options.list.1}/{options.list.length}/{options.host.length ?? x}",
                "http://h/b/2/x",
            ),
        ] {
            let normalized =
                normalize_with(json!({ "url": format!("http://h/{tokens}") }), &data, &vars)
                    .unwrap()
                    .unwrap();
            assert_eq!(
                normalized.check,
                ReadyCheck::Url(url.to_string()),
                "{tokens}"
            );
        }
    }

    #[test]
    fn treats_a_boolean_as_an_unset_host_or_port() {
        for flag in [true, false] {
            let data = data_with(json!({ "host": flag, "port": flag }));
            assert_eq!(
                normalize_with(
                    json!({ "port": "{options.port ?? 5173}", "host": "{options.host ?? localhost}" }),
                    &data,
                    &[]
                )
                .unwrap()
                .unwrap()
                .check,
                ReadyCheck::Port {
                    port: 5173,
                    host: Some("localhost".to_string())
                }
            );
            assert_eq!(
                normalize_with(
                    json!({ "port": 3000, "host": "{options.host}" }),
                    &data,
                    &[]
                ),
                Err(invalid("\"{options.host}\" has no value"))
            );
        }
    }

    #[test]
    fn skips_the_check_when_the_server_picks_the_port() {
        for (config, options) in [
            (json!({ "port": 0 }), json!({})),
            (json!({ "port": "auto" }), json!({})),
            (
                json!({ "port": "{options.port ?? 4200}" }),
                json!({ "port": 0 }),
            ),
            (
                json!({ "port": "{options.port ?? 4200}" }),
                json!({ "port": "0" }),
            ),
            (
                json!({ "port": "{options.port ?? 4200}" }),
                json!({ "port": "auto" }),
            ),
            (
                json!({ "port": "{options.port ?? 4200}" }),
                json!({ "port": "" }),
            ),
        ] {
            assert_eq!(
                normalize_with(config.clone(), &data_with(options.clone()), &[]),
                Ok(None),
                "{config} with {options}"
            );
        }
    }

    #[test]
    fn treats_an_empty_env_var_as_an_unset_port() {
        assert_eq!(
            normalize_with(
                json!({ "port": "{env.PORT ?? 4200}" }),
                &data(),
                &[("PORT", "")]
            )
            .unwrap()
            .unwrap()
            .check,
            ReadyCheck::Port {
                port: 4200,
                host: None
            }
        );
    }

    // A waiter in another process can't read PORT and checks the host, so the
    // producer's process must check it too
    #[test]
    fn checks_the_host_when_the_server_picks_the_port() {
        assert_eq!(
            normalize_with(
                json!({ "port": "{env.PORT}", "host": "{options.host}" }),
                &data_with(json!({})),
                &[("PORT", "0")]
            ),
            Err(invalid("\"{options.host}\" has no value"))
        );
    }

    #[test]
    fn reads_env_tokens_with_the_platform_case_rule() {
        let normalize_port = |config| normalize_with(config, &data(), &[("Port", "5000")]);
        let port = normalize_port(json!({ "port": "{env.PORT}" }));
        if cfg!(windows) {
            assert_eq!(
                port.unwrap().unwrap().check,
                ReadyCheck::Port {
                    port: 5000,
                    host: None
                }
            );
        } else {
            assert_eq!(port, Err(invalid("\"{env.PORT}\" has no value")));
        }
        assert_eq!(
            normalize_port(json!({ "port": "{env.READY_PORT}" })),
            Err(invalid("\"{env.READY_PORT}\" has no value"))
        );
    }

    #[test]
    fn rejects_invalid_config() {
        let url = "\"url\" must be an http or https URL";
        let port = "\"port\" must be an integer from 0 to 65535, or \"auto\"";
        for (config, reason) in [
            (json!({ "url": "ftp://x" }), url),
            (json!({ "url": "not a url" }), url),
            (
                json!({ "url": "http://localhost:{options.prot}" }),
                "\"{options.prot}\" has no value",
            ),
            (
                json!({ "command": "echo {options.server}" }),
                "\"{options.server}\" is not a string or a number",
            ),
            (json!({ "url": "http://localhost:{option.port}" }), url),
            (
                json!({ "url": "http://localhost:{options.prot ?? env.NX_READY_WHEN_UNSET}" }),
                "\"{options.prot ?? env.NX_READY_WHEN_UNSET}\" has no value",
            ),
            (
                json!({ "port": "{options.port ?? 4200 ?? env.PORT}" }),
                "\"{options.port ?? 4200 ?? env.PORT}\" has a fallback after the literal \"4200\" that can never be used",
            ),
            (
                json!({ "port": "{port}" }),
                "\"port\" contains an unknown placeholder",
            ),
            (json!({ "port": "{options.host}" }), port),
            // Only a port reads `auto` as a port the server picks
            (json!({ "url": "http://localhost:{options.hmrPort}" }), url),
        ] {
            assert_eq!(
                normalize_with(config.clone(), &data(), &[]),
                Err(invalid(reason)),
                "{config}"
            );
        }
    }

    #[test]
    fn fills_in_the_default_timeout_of_a_signal() {
        assert_eq!(
            normalized(json!({ "signal": true })),
            NormalizedReadyWhen {
                timeout_ms: 600_000,
                interval_ms: None,
                check: ReadyCheck::Signal,
            }
        );
        assert_eq!(
            normalized(json!({ "signal": true, "timeout": 5000 })).timeout_ms,
            5000
        );
    }

    #[test]
    fn gives_a_command_check_the_env_and_options_the_producer_runs_with() {
        let data = ReadyWhenData {
            options_json: r#"{"port":4400,"command":"serve"}"#.to_string(),
            ..data_with(json!({ "command": "serve", "port": 4400 }))
        };
        let normalized = normalize_with(
            json!({ "command": "check-ready" }),
            &data,
            &[("NX_TASK_ENV", "yes"), ("NX_READY_WHEN_PORT", "5001")],
        )
        .unwrap()
        .unwrap();
        assert_eq!(
            normalized.check,
            ReadyCheck::Command {
                command: "check-ready".to_string(),
                env: env(&[
                    ("NX_TASK_ENV", "yes"),
                    ("NX_READY_WHEN_PORT", "5001"),
                    ("NX_TASK_OPTIONS", r#"{"port":4400,"command":"serve"}"#),
                ]),
            }
        );
    }

    #[test]
    fn turns_a_probe_into_its_config() {
        let config =
            normalized(json!({ "url": "http://h/{__typename}", "timeout": 5, "interval": 2 }))
                .to_probe_config()
                .unwrap();
        assert_eq!(config.url.as_deref(), Some("http://h/{__typename}"));
        assert_eq!((config.timeout, config.interval), (5, Some(2)));
        assert_eq!((config.port, config.command), (None, None));

        let config = normalized(json!({ "port": 3000, "host": "localhost" }))
            .to_probe_config()
            .unwrap();
        assert_eq!(
            (config.port, config.host.as_deref()),
            (Some(3000), Some("localhost"))
        );
        assert_eq!((config.timeout, config.interval), (600_000, None));

        let config = normalized(json!({ "port": 3000, "host": "local-ipv4" }))
            .to_probe_config()
            .unwrap();
        let host = config.host.unwrap();
        assert!(host.parse::<std::net::Ipv4Addr>().is_ok(), "{host}");

        let config = normalized(json!({ "command": "true" }))
            .to_probe_config()
            .unwrap();
        assert_eq!(config.command.as_deref(), Some("true"));
        assert!(config.env.unwrap().contains_key(TASK_OPTIONS_ENV));

        assert!(
            normalized(json!({ "logMatches": "a" }))
                .to_probe_config()
                .is_none()
        );
        assert!(
            normalized(json!({ "signal": true }))
                .to_probe_config()
                .is_none()
        );
    }

    #[test]
    fn leaves_only_the_values_that_read_the_env_to_the_producer_process() {
        assert_eq!(
            check_of(json!({ "url": "http://localhost:{options.port}" })),
            Ok(wait(600_000, "url http://localhost:4200"))
        );
        // options.port has a value, so the env is never read
        assert_eq!(
            check_of(json!({ "port": "{options.port ?? env.PORT}" })),
            Ok(wait(600_000, "port 4200"))
        );
        assert_eq!(
            check_of(json!({ "port": "{options.unset ?? env.PORT}", "host": "h", "timeout": 5 })),
            Ok(wait(5, "port h:{options.unset ?? env.PORT}"))
        );
        assert_eq!(
            check_of(json!({ "logMatches": ["on {env.PORT}", "ready"] })),
            Ok(wait(600_000, "logMatches \"on {env.PORT}\", \"ready\""))
        );
        assert_eq!(
            check_of(json!({ "command": "curl {env.URL}" })),
            Ok(wait(600_000, "command \"curl {env.URL}\""))
        );
        assert_eq!(
            check_of(json!({ "signal": true })),
            Ok(wait(600_000, "signal"))
        );
        assert_eq!(
            resolve(
                &config(&json!({ "url": "http://localhost:{env.PORT}" })),
                TASK,
                &data(),
                None
            )
            .unwrap()
            .check,
            ResolvedCheck::Url(MaybeDeferred::Deferred(
                "http://localhost:{env.PORT}".to_string()
            ))
        );
    }

    #[test]
    fn waits_for_the_producer_to_start_when_the_server_picks_the_port() {
        assert_eq!(
            check_of(json!({ "port": "auto", "host": "h" })),
            Ok(wait(600_000, "port h:auto"))
        );
        assert_eq!(check_of(json!({ "port": 0 })), Ok(wait(600_000, "port 0")));
    }

    #[test]
    fn check_rejects_what_it_can_check_without_the_env() {
        for (config, reason) in [
            (
                json!({ "port": "{options.prot}" }),
                "\"{options.prot}\" has no value",
            ),
            (
                json!({ "port": "{env.PORT}", "host": "{options.prot}" }),
                "\"{options.prot}\" has no value",
            ),
        ] {
            assert_eq!(check_of(config), Err(invalid(reason)));
        }
    }

    #[test]
    fn describes_a_timeout() {
        assert_eq!(
            check_of(json!({ "port": 4200, "timeout": 90_000 }))
                .unwrap()
                .timeout_message(TASK),
            "Task \"app:serve\" did not become ready within 1m 30s (readyWhen: port 4200). \
             If it needs longer, set \"timeout\": 180000 in the target's \"readyWhen\", as { \"...\": true, \"timeout\": 180000 } to keep an inferred check. \
             To change the check, set \"readyWhen\" on the target or in \"targetDefaults\" in nx.json, or set it to null to turn it off."
        );
        assert!(
            timeout_message(TASK, MAX_DURATION, "signal")
                .contains("set \"timeout\": 2147483647 in")
        );
        assert!(
            normalized(json!({ "port": 3000, "host": "local-ip", "timeout": 1500 }))
                .timeout_message(TASK)
                .contains("within 1.5s (readyWhen: port local-ip:3000)")
        );
    }

    #[test]
    fn describes_a_producer_that_is_not_ready() {
        assert_eq!(
            not_ready_message(TASK, NotReadyReason::WasStopped),
            "Task \"app:serve\" was stopped before it became ready."
        );
        assert_eq!(
            not_ready_message(TASK, NotReadyReason::Exited),
            "Task \"app:serve\" exited before it became ready."
        );
        assert_eq!(
            producer_failed_message(TASK),
            "Task \"app:serve\" failed its readiness check in the process that started it."
        );
    }
}
