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

use serde_json::{Map, Value};

use super::tokens::{Scope, TokenError, parse_tokens, render_tokens};
use crate::native::tasks::js_value::number_to_string;
use crate::native::tasks::readiness::ReadinessProbeConfig;
use crate::native::tui::utils::format_duration;
use read::{read_env, read_path};
pub use startup_host::resolve_startup_host;

pub const DEFAULT_READY_TIMEOUT: u32 = 600_000;
// Node timers take at most a signed 32-bit count of milliseconds
pub const MAX_DURATION: u32 = 2_147_483_647;
/// A command check reads the options its producer runs with from this variable
pub const TASK_OPTIONS_ENV: &str = "NX_TASK_OPTIONS";

const PROBE_KEYS: [&str; 5] = ["url", "port", "command", "logMatches", "signal"];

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

#[derive(Debug, Clone, PartialEq, Eq)]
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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NotReadyReason {
    Exited,
    WasStopped,
    Failed,
}

pub fn resolve(
    config: &Value,
    task_id: &str,
    data: &ReadyWhenData,
    env: Option<&HashMap<String, String>>,
) -> Result<Resolved, InvalidReadyWhen> {
    let env = env.map_or(Env::Unknown, Env::Known);
    resolve_in(config, task_id, data, env).map_err(|e| match e {
        NormalizeError::Invalid(e) => e,
        NormalizeError::Env(_) => unreachable!("only an env that failed to build fails to read"),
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
    config: &Value,
    task_id: &str,
    data: &ReadyWhenData,
    env: Env,
) -> Result<Resolved, NormalizeError> {
    let resolver = Resolver { task_id, data, env };
    let invalid = |reason: &str| NormalizeError::Invalid(resolver.invalid(reason));
    let empty = Map::new();
    let config = match config {
        Value::Object(config) => config,
        // `typeof [] === 'object'`, and an array has none of the keys
        Value::Array(_) => &empty,
        _ => return Err(invalid("expected an object")),
    };
    let get = |key: &str| config.get(key).filter(|value| !value.is_null());

    let present: Vec<&str> = PROBE_KEYS
        .into_iter()
        .filter(|key| get(key).is_some())
        .collect();
    let &[kind] = present.as_slice() else {
        let keys: Vec<String> = PROBE_KEYS.iter().map(|key| format!("\"{key}\"")).collect();
        return Err(invalid(&format!(
            "expected exactly one of {}",
            keys.join(", ")
        )));
    };
    let timeout_ms = match get("timeout") {
        None => DEFAULT_READY_TIMEOUT,
        Some(timeout) => duration(timeout).ok_or_else(|| {
            invalid(&format!(
                "\"timeout\" must be an integer from 1 to {MAX_DURATION}"
            ))
        })?,
    };
    let interval_ms = get("interval")
        .map(|interval| {
            duration(interval).ok_or_else(|| {
                invalid(&format!(
                    "\"interval\" must be an integer from 1 to {MAX_DURATION}"
                ))
            })
        })
        .transpose()?;

    let check = match kind {
        "url" => match resolver.resolve(config.get("url"), Field::Plain)? {
            Rendered::Deferred(written) => ResolvedCheck::Url(MaybeDeferred::Deferred(written)),
            Rendered::Text(url) if is_http_url(&url) => {
                ResolvedCheck::Url(MaybeDeferred::Known(url))
            }
            _ => return Err(invalid("\"url\" must be an http or https URL")),
        },
        "port" => {
            let port = match resolver.resolve_without_braces(config, "port", Field::Port)? {
                Rendered::Deferred(written) => Some(Port::Deferred(written)),
                Rendered::Text(port)
                    if !port.is_empty() && port.bytes().all(|b| b.is_ascii_digit()) =>
                {
                    port.parse().ok().and_then(Port::number)
                }
                Rendered::Text(port) if port == "auto" => Some(Port::Picked(PickedPort::Auto)),
                Rendered::Raw(Some(Value::Number(port))) => port.as_f64().and_then(Port::number),
                _ => None,
            }
            .ok_or_else(|| invalid("\"port\" must be an integer from 0 to 65535, or \"auto\""))?;
            let host = match resolver.resolve_without_braces(config, "host", Field::Host)? {
                Rendered::Raw(None | Some(Value::Null)) => None,
                Rendered::Deferred(written) => Some(MaybeDeferred::Deferred(written)),
                Rendered::Text(host) if !host.is_empty() => Some(MaybeDeferred::Known(host)),
                _ => return Err(invalid("\"host\" must be a non-empty string")),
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
        "command" => match resolver.resolve(config.get("command"), Field::Plain)? {
            Rendered::Deferred(written) => ResolvedCheck::Command(MaybeDeferred::Deferred(written)),
            Rendered::Text(command) if !command.is_empty() => {
                ResolvedCheck::Command(MaybeDeferred::Known(command))
            }
            _ => return Err(invalid("\"command\" must be a non-empty string")),
        },
        "logMatches" => {
            let written: Vec<&Value> = match &config["logMatches"] {
                Value::Array(matches) => matches.iter().collect(),
                single => vec![single],
            };
            // Every value resolves before any is checked, as the TS `map` does
            let rendered = written
                .into_iter()
                .map(|value| resolver.resolve(Some(value), Field::Plain))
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
        _ => {
            if config["signal"] != Value::Bool(true) {
                return Err(invalid("\"signal\" must be true"));
            }
            if interval_ms.is_some() {
                return Err(invalid("\"interval\" is not used by \"signal\""));
            }
            ResolvedCheck::Signal
        }
    };
    Ok(Resolved {
        timeout_ms,
        interval_ms,
        check,
    })
}

/// `checkReadyWhen`: checks every value that doesn't read the producer's env
pub fn check(
    config: &Value,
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
    /// What building the env threw
    Env(String),
}

/// The probe of a producer started with `env`; `None` when the server picks
/// its port. An `env` that failed to build fails where JS's lazy `env()`
/// first runs: at the first value that reads it, or for a command check.
pub fn normalize(
    config: &Value,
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

/// `notReadyError`'s message
pub fn not_ready_message(task_id: &str, reason: NotReadyReason) -> String {
    let reason = match reason {
        NotReadyReason::Exited => "exited",
        NotReadyReason::WasStopped => "was stopped",
        NotReadyReason::Failed => "failed",
    };
    format!("Task \"{task_id}\" {reason} before it became ready.")
}

/// `ProducerFailedError`'s message: the row carries only the status
pub fn producer_failed_message(task_id: &str) -> String {
    format!("Task \"{task_id}\" failed its readiness check in the process that started it.")
}

/// Only a signal check reports a URL, which its waiters get as `NX_READY_URL`.
/// Takes the raw config, and never fails on an invalid one
pub fn may_report_ready_url(config: Option<&Value>) -> bool {
    config.and_then(probe_key) == Some("signal")
}

fn probe_key(config: &Value) -> Option<&'static str> {
    let Value::Object(config) = config else {
        return None;
    };
    PROBE_KEYS
        .into_iter()
        .find(|key| config.get(*key).is_some_and(|value| !value.is_null()))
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

/// A value once its tokens resolve. `Raw` is a value that isn't a string, as written
enum Rendered<'v> {
    Raw(Option<&'v Value>),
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

    fn resolve<'v>(
        &self,
        value: Option<&'v Value>,
        field: Field,
    ) -> Result<Rendered<'v>, NormalizeError> {
        let Some(Value::String(written)) = value else {
            return Ok(Rendered::Raw(value));
        };
        let scope = ReadyWhenScope {
            resolver: self,
            field,
        };
        let nodes = parse_tokens(written, &scope)
            .map_err(|reason| NormalizeError::Invalid(self.invalid(&reason.to_string())))?;
        match render_tokens(&nodes, &scope) {
            Ok(text) => Ok(Rendered::Text(text)),
            Err(RenderError::EnvUnknown) => Ok(Rendered::Deferred(written.clone())),
            Err(RenderError::EnvFailed(error)) => Err(NormalizeError::Env(error)),
            Err(RenderError::Invalid(error)) => Err(NormalizeError::Invalid(error)),
        }
    }

    // Braces are never valid in a host or port once resolved, so a leftover is
    // a typo. A url keeps them: they are legal in its path and query.
    fn resolve_without_braces<'v>(
        &self,
        config: &'v Map<String, Value>,
        key: &str,
        field: Field,
    ) -> Result<Rendered<'v>, NormalizeError> {
        let rendered = self.resolve(config.get(key), field)?;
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
pub fn nests_too_deep(config: &Value) -> bool {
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
    match config {
        Value::String(text) => matches!(parse_tokens(text, &Names), Err(TokenError::TooDeep)),
        Value::Array(items) => items.iter().any(nests_too_deep),
        Value::Object(map) => map.values().any(nests_too_deep),
        _ => false,
    }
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
            Env::Known(env) => Ok(read_env(env, name, cfg!(windows))),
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
        config: Value,
        data: &ReadyWhenData,
        vars: &[(&str, &str)],
    ) -> Result<Option<NormalizedReadyWhen>, InvalidReadyWhen> {
        normalize(&config, TASK, data, Ok(&env(vars))).map_err(|e| match e {
            NormalizeError::Invalid(e) => e,
            NormalizeError::Env(e) => panic!("{e}"),
        })
    }

    #[test]
    fn normalizes_with_an_env_that_failed_to_build_until_its_first_read() {
        let data = data();
        let failed = |config: Value| normalize(&config, TASK, &data, Err("ENOENT"));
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
            // JS throws at the read, before it checks what follows
            json!({ "port": "{env.PORT}", "host": "" }),
            json!({ "logMatches": ["{env.A}", ""] }),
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

    fn check_of(config: Value) -> Result<ReadyWhenWait, InvalidReadyWhen> {
        check(&config, TASK, &data_with(json!({ "port": 4200 })))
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
        assert!(nests_too_deep(&json!({ "env": { "A": deep } })));
        let shallow = "{options.unset ?? ".repeat(64) + "4200" + &"}".repeat(64);
        assert!(!nests_too_deep(&json!({ "port": shallow })));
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
                "{options.list.1}/{options.list.length}/{options.host.length}",
                "http://h/b/2/9",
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
        let one_of =
            "expected exactly one of \"url\", \"port\", \"command\", \"logMatches\", \"signal\"";
        let timeout = "\"timeout\" must be an integer from 1 to 2147483647";
        let url = "\"url\" must be an http or https URL";
        let port = "\"port\" must be an integer from 0 to 65535, or \"auto\"";
        let log_matches = "\"logMatches\" must be a non-empty string or an array of them";
        for (config, reason) in [
            (json!("ready on"), "expected an object"),
            (json!(null), "expected an object"),
            (json!({}), one_of),
            (json!([]), one_of),
            (json!({ "url": "http://x", "port": 1 }), one_of),
            (json!({ "url": "ftp://x" }), url),
            (json!({ "url": "not a url" }), url),
            (json!({ "url": 4200 }), url),
            (json!({ "port": 70000 }), port),
            (json!({ "port": 80.5 }), port),
            (json!({ "port": -1 }), port),
            (json!({ "port": true }), port),
            (
                json!({ "port": 80, "host": "" }),
                "\"host\" must be a non-empty string",
            ),
            (
                json!({ "port": 80, "host": 1 }),
                "\"host\" must be a non-empty string",
            ),
            (
                json!({ "command": "" }),
                "\"command\" must be a non-empty string",
            ),
            (json!({ "logMatches": [] }), log_matches),
            (json!({ "logMatches": ["a", ""] }), log_matches),
            (json!({ "port": 80, "timeout": 0 }), timeout),
            (json!({ "port": 80, "timeout": 2_147_483_648u64 }), timeout),
            (json!({ "port": 80, "timeout": "5" }), timeout),
            (
                json!({ "port": 80, "interval": 1.5 }),
                "\"interval\" must be an integer from 1 to 2147483647",
            ),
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
            // Every value resolves before any is checked
            (
                json!({ "logMatches": [5, "{options.prot}"] }),
                "\"{options.prot}\" has no value",
            ),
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
    fn rejects_an_invalid_signal() {
        for (config, reason) in [
            (json!({ "signal": false }), "\"signal\" must be true"),
            (
                json!({ "signal": true, "interval": 10 }),
                "\"interval\" is not used by \"signal\"",
            ),
            (
                json!({ "signal": true, "port": 1 }),
                "expected exactly one of \"url\", \"port\", \"command\", \"logMatches\", \"signal\"",
            ),
        ] {
            assert_eq!(normalize_with(config, &data(), &[]), Err(invalid(reason)));
        }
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
                &json!({ "url": "http://localhost:{env.PORT}" }),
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
                json!({ "port": "{env.PORT}", "host": "" }),
                "\"host\" must be a non-empty string",
            ),
            (
                json!({ "logMatches": ["", "{env.READY_TEXT}"] }),
                "\"logMatches\" must be a non-empty string or an array of them",
            ),
            (
                json!({ "url": "http://localhost:{env.PORT}", "timeout": 0 }),
                "\"timeout\" must be an integer from 1 to 2147483647",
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

    #[test]
    fn reports_a_ready_url_only_for_a_signal_check() {
        assert!(may_report_ready_url(Some(&json!({ "signal": true }))));
        assert!(may_report_ready_url(Some(&json!({ "signal": false }))));
        assert!(!may_report_ready_url(Some(
            &json!({ "url": "http://x", "signal": true })
        )));
        assert!(!may_report_ready_url(Some(
            &json!({ "url": null, "port": 1 })
        )));
        assert!(!may_report_ready_url(Some(&json!({}))));
        assert!(!may_report_ready_url(Some(&json!("signal"))));
        assert!(!may_report_ready_url(Some(&Value::Null)));
        assert!(!may_report_ready_url(None));
    }
}
