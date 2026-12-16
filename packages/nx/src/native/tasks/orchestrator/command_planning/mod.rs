//! What run-commands runs without `usePty` (`planPlainCommands` in
//! `fixtures/gen-corpus.js`), for input its port reads exactly. Other input, such as an option named after a JS prototype member, fails the task.

use std::cell::{OnceCell, RefCell};
use std::collections::HashMap;
use std::path::Path;

use super::output::output_style::CommandStyle;
use crate::native::tasks::executor_options::{
    CombineError, ExecutorOptions, RUN_COMMANDS_SCHEMA, combine_options_for_executor,
};
use crate::native::tasks::readiness::ready_when::tokens::{
    Scope, TokenError, parse_tokens, render_tokens,
};
use nx_dotenv::{DotEnvError, DotEnvFiles, WithUndefined};
use nx_js_value::strict_equals;
use nx_js_value::{JsObject, JsValue, is_js_whitespace};
use yargs::{parse_args_string, parse_unparsed};

mod plan;
mod win32;
mod yargs;

pub use plan::{CommandsPlan, ForkPlan, TaskPlan};

/// What `getEnvVariablesForTask` holds undefined when unset
const UNDEFINED_WHEN_UNSET: [&str; 3] = [
    "NX_SKIP_NX_CACHE",
    "NX_TASK_TARGET_CONFIGURATION",
    "NX_TASK_HASH",
];

type Object = JsObject<JsValue>;

/// Why there is no plan
#[derive(Debug, PartialEq)]
pub enum PlanError {
    /// What JS throws, which fails the task, after `normalizeOptions` warned
    /// of `warnings`
    Thrown {
        error: JsError,
        warnings: Vec<String>,
    },
    /// Input its port does not read exactly, and why
    Unread(String),
}

impl PlanError {
    pub fn thrown(error: JsError) -> Self {
        PlanError::Thrown {
            error,
            warnings: vec![],
        }
    }
}

impl From<String> for PlanError {
    fn from(reason: String) -> Self {
        PlanError::Unread(reason)
    }
}

impl From<&str> for PlanError {
    fn from(reason: &str) -> Self {
        PlanError::Unread(reason.into())
    }
}

/// An error JS throws
#[derive(Debug, Clone, PartialEq)]
pub struct JsError {
    /// `e.name`, or `None` for a `SchemaError`, which has no stack
    pub name: Option<&'static str>,
    pub message: String,
}

impl JsError {
    pub fn error(message: impl Into<String>) -> Self {
        JsError {
            name: Some("Error"),
            message: message.into(),
        }
    }

    /// `e.stack ?? e.message`, without the stack's frames. Verbose JS logs
    /// `util.inspect(e)`, which adds the frames and an fs error's fields
    pub fn stack(&self) -> String {
        match self.name {
            Some(name) => format!("{name}: {}", self.message),
            None => self.message.clone(),
        }
    }
}

/// The options `runTask` combines for a run-commands task, from the JSON of
/// `{ overrides, configuration, options, configurations }`
pub fn run_commands_options(input: &str, verbose: bool) -> Result<Object, PlanError> {
    let task: JsValue = serde_json::from_str(input).map_err(|e| e.to_string())?;
    match combine_options_for_executor(&task, &RUN_COMMANDS_SCHEMA, None, None, verbose) {
        Ok(ExecutorOptions { options, warnings }) if warnings.is_empty() => Ok(options),
        Err(CombineError::Thrown { message, warnings }) if warnings.is_empty() => {
            let name = thrown_as_error(&message).then_some("Error");
            Err(PlanError::thrown(JsError { name, message }))
        }
        Ok(_) | Err(CombineError::Thrown { .. }) => Err("JS logs deprecation warnings".into()),
        Err(CombineError::Unmirrored(reason)) => Err(reason.into()),
    }
}

/// Whether JS throws `message` as an `Error` rather than a `SchemaError`
fn thrown_as_error(message: &str) -> bool {
    [
        "Options did not match schema",
        "Invalid schema file.",
        "$ref should",
        "Cannot resolve ",
    ]
    .iter()
    .any(|start| message.starts_with(start))
}

/// run-commands' `propKeys`
const PROP_KEYS: [&str; 18] = [
    "command",
    "commands",
    "color",
    "no-color",
    "parallel",
    "no-parallel",
    "readyWhen",
    "readyWhenStatus",
    "cwd",
    "args",
    "envFile",
    "__unparsed__",
    "env",
    "usePty",
    "streamOutput",
    "verbose",
    "forwardAllArgs",
    "tty",
];

/// What `planPlainCommands` reads besides the options
pub struct PlanContext<'a> {
    pub task_id: &'a str,
    pub root: &'a str,
    /// `getEnvVariablesForTask`'s env for the task
    pub base_env: HashMap<String, String>,
    /// `process.execPath`
    pub exec_path: &'a str,
    pub color_supported: bool,
    pub dotenv: &'a mut DotEnvFiles,
    /// Whether to read paths, `PATH` and env names as Node does on Windows
    pub windows: bool,
}

struct Command {
    command: String,
    forward_all_args: Option<JsValue>,
    style: CommandStyle,
}

/// `planPlainCommands(options)`, with `usePty` and `streamOutput` off, or
/// what `runCommands` throws before it runs anything
pub fn plan_plain_commands(
    options: &Object,
    cx: &mut PlanContext,
) -> Result<CommandsPlan, PlanError> {
    let cwd = calculate_cwd(options.get("cwd"), cx.root, cx.windows)?;

    // `normalizeOptions`
    let ready_when: Vec<String> = match options.get("readyWhen") {
        Some(JsValue::String(s)) if !s.is_empty() => vec![s.clone()],
        None | Some(JsValue::Null) => vec![],
        Some(JsValue::Array(items)) => items
            .iter()
            .map(|item| item.as_str().map(String::from))
            .collect::<Option<_>>()
            .ok_or("readyWhen holds a value that is not a string")?,
        Some(_) => return Err("JS cannot map this readyWhen".into()),
    };
    let mut parallel = options.get("parallel").is_some_and(JsValue::truthy);
    let mut commands = match options.get("command").filter(|c| c.truthy()) {
        Some(command) => {
            parallel = !ready_when.is_empty();
            let command = match command {
                JsValue::String(s) => s.clone(),
                JsValue::Array(parts) => parts
                    .iter()
                    .map(|part| match part {
                        JsValue::Null => String::new(),
                        part => part.template(),
                    })
                    .collect::<Vec<_>>()
                    .join(" "),
                _ => return Err("The command is not a string".into()),
            };
            vec![Command {
                command,
                forward_all_args: None,
                style: CommandStyle::default(),
            }]
        }
        None => match options.get("commands") {
            Some(JsValue::Array(commands)) => commands
                .iter()
                .map(command_from)
                .collect::<Result<_, _>>()?,
            Some(commands) if commands.truthy() => return Err("commands is not an array".into()),
            _ => {
                return Err(PlanError::thrown(JsError::error(
                    "ERROR: Bad executor config for run-commands - either \"command\" or \"commands\" must be set.",
                )));
            }
        },
    };

    // `normalizeArgs`
    let args = match options.get("args") {
        None => None,
        Some(JsValue::String(s)) => Some(s.clone()),
        Some(JsValue::Array(parts)) => Some(
            parts
                .iter()
                .map(|part| match part {
                    JsValue::Null => String::new(),
                    part => part.template(),
                })
                .collect::<Vec<_>>()
                .join(" "),
        ),
        Some(_) => return Err("args is neither a string nor an array".into()),
    };
    let unparsed: Vec<String> = match options.get("__unparsed__") {
        Some(JsValue::Array(items)) => items
            .iter()
            .map(|item| item.as_str().map(String::from))
            .collect::<Option<_>>()
            .ok_or("__unparsed__ holds a value that is not a string")?,
        _ => return Err("__unparsed__ is not an array".into()),
    };
    let unparsed_args = parse_unparsed(&unparsed)?;
    let mut unknown = Object::default();
    for (key, value) in options.entries() {
        if !PROP_KEYS.contains(&key.as_str()) && !unparsed_args.contains(&key) {
            unknown.set(&key, value.clone());
        }
    }
    // `parseArgs`
    let from_args = match args.as_deref().filter(|a| !a.is_empty()) {
        Some(args) => parse_args_string(args)?,
        None => Object::default(),
    };
    let mut parsed_args = unknown.clone();
    for (key, value) in from_args.entries().chain(unparsed_args.entries()) {
        parsed_args.set(&key, value.clone());
    }
    // JS uses an unknown option only if `parsedArgs[k] === unknownOptions[k]`
    for (key, value) in from_args.entries() {
        if unknown.get(&key).is_some_and(|u| !strict_equals(u, value)) {
            unknown.remove(&key);
        }
    }
    let opts = ArgsOptions {
        args,
        unparsed,
        unparsed_args,
        unknown,
        parsed_args,
    };

    let task_id = cx.task_id;
    let color_supported = cx.color_supported;
    let env = LazyEnv {
        options,
        cwd: &cwd,
        cx: RefCell::new(cx),
        built: OnceCell::new(),
    };
    let mut forwards_unknown_options = false;
    for c in &mut commands {
        let forward_all_args = c
            .forward_all_args
            .clone()
            .filter(|v| *v != JsValue::Null)
            .or_else(|| options.get("forwardAllArgs").cloned())
            .filter(|v| *v != JsValue::Null)
            .is_none_or(|v| v.truthy());
        forwards_unknown_options |=
            !c.command.contains("{args.") && (c.command.contains("{args}") || forward_all_args);
        c.command = interpolate_args_into_command(&c.command, &opts, forward_all_args, &env)?;
    }
    let warnings = match forwards_unknown_options {
        true => opts.dropped_unknown_options(),
        false => vec![],
    };
    let warnings: Vec<String> = warnings
        .iter()
        .map(|option| {
            format!(
                "Option \"{option}\" was not forwarded to the command for {task_id} because its value is an object or array. Use \"args\" to pass extra values to the command."
            )
        })
        .collect();

    let styles: Vec<CommandStyle> = commands.iter().map(|c| c.style.clone()).collect();
    let styled = styles.iter().any(|s| {
        [&s.prefix, &s.prefix_color, &s.color, &s.bg_color]
            .iter()
            .any(|v| v.as_deref().is_some_and(|v| !v.is_empty()))
    });
    // `runCommands` warns, then throws for these
    let serial_only = match (ready_when.is_empty(), styled) {
        _ if parallel => None,
        (false, _) => Some("\"readyWhen\" can only be used when \"parallel=true\"."),
        (true, true) => Some(
            "\"prefix\", \"prefixColor\", \"color\" and \"bgColor\" can only be set when \"parallel=true\".",
        ),
        (true, false) => None,
    };
    if let Some(rule) = serial_only {
        return Err(PlanError::Thrown {
            error: JsError::error(format!(
                "ERROR: Bad executor config for run-commands - {rule}"
            )),
            warnings,
        });
    }
    // `runCommands` builds no env for no commands
    let (env, env_error) = match commands.is_empty() {
        true => (HashMap::new(), None),
        false => match env.into_env() {
            Ok(env) => (env, None),
            Err(PlanError::Thrown { error, .. }) => (HashMap::new(), Some(error.message)),
            Err(unread) => return Err(unread),
        },
    };
    let dim = if color_supported {
        "\x1b[2m> \x1b[22m"
    } else {
        "> "
    };
    Ok(CommandsPlan {
        headers: commands
            .iter()
            .map(|c| format!("{dim}{}\r\n\r\n", c.command))
            .collect(),
        commands: commands.into_iter().map(|c| c.command).collect(),
        cwd,
        env,
        stream_output: false,
        parallel,
        tty: match options.get("tty") {
            Some(JsValue::Bool(tty)) => Some(*tty),
            None => None,
            Some(_) => return Err("tty is not a boolean".into()),
        },
        styles,
        ready_when,
        warnings,
        prefix: None,
        env_error,
    })
}

fn optional_string(value: Option<&JsValue>) -> Result<Option<String>, String> {
    match value {
        None => Ok(None),
        Some(JsValue::String(s)) => Ok(Some(s.clone())),
        Some(_) => Err("A command's style is not a string".into()),
    }
}

fn command_from(value: &JsValue) -> Result<Command, String> {
    match value {
        JsValue::String(command) => Ok(Command {
            command: command.clone(),
            forward_all_args: None,
            style: CommandStyle::default(),
        }),
        JsValue::Object(c) => {
            let Some(JsValue::String(command)) = c.get("command") else {
                return Err("A command is not a string".into());
            };
            Ok(Command {
                command: command.clone(),
                forward_all_args: c.get("forwardAllArgs").cloned(),
                style: CommandStyle {
                    // Run-commands tests it for truth
                    prefix: optional_string(c.get("prefix"))?.filter(|p| !p.is_empty()),
                    prefix_color: optional_string(c.get("prefixColor"))?,
                    color: optional_string(c.get("color"))?,
                    bg_color: optional_string(c.get("bgColor"))?,
                },
            })
        }
        _ => Err("A command is neither a string nor an object".into()),
    }
}

/// `path.posix.normalize`
fn normalize(path: &str) -> String {
    if path.is_empty() {
        return ".".into();
    }
    let absolute = path.starts_with('/');
    let mut segments: Vec<&str> = vec![];
    for segment in path.split('/') {
        match segment {
            "" | "." => {}
            ".." if segments.last().is_some_and(|s| *s != "..") => {
                segments.pop();
            }
            ".." if !absolute => segments.push(".."),
            ".." => {}
            segment => segments.push(segment),
        }
    }
    let mut out = segments.join("/");
    if out.is_empty() && !absolute {
        out = ".".into();
    }
    if !out.is_empty() && path.ends_with('/') {
        out.push('/');
    }
    if absolute { format!("/{out}") } else { out }
}

/// `getReadyWhen`'s env for a run-commands server: `processEnv` over the
/// options its check reads, built apart from its commands' env
pub fn ready_when_env(
    options_json: &str,
    cx: &mut PlanContext,
) -> Result<HashMap<String, String>, PlanError> {
    let JsValue::Object(options) = serde_json::from_str(options_json).map_err(|e| e.to_string())?
    else {
        return Err("The options are not an object".into());
    };
    let cwd = calculate_cwd(options.get("cwd"), cx.root, cx.windows)?;
    process_env(&options, &cwd, cx)
}

/// `calculateCwd`
fn calculate_cwd(cwd: Option<&JsValue>, root: &str, windows: bool) -> Result<String, String> {
    match cwd.filter(|c| c.truthy()) {
        None => Ok(root.to_string()),
        Some(JsValue::String(cwd)) if windows && win32::is_absolute(cwd) => Ok(cwd.clone()),
        // Such as `CON:`, which Node 26 joins without normalizing
        Some(JsValue::String(cwd))
            if windows && cwd.char_indices().any(|(i, c)| c == ':' && i != 1) =>
        {
            Err("Node versions join a cwd with a colon past its drive differently".into())
        }
        Some(JsValue::String(cwd)) if windows => Ok(win32::join(&[root, cwd])),
        Some(JsValue::String(cwd)) if cwd.starts_with('/') => Ok(cwd.clone()),
        Some(JsValue::String(cwd)) => Ok(normalize(&format!("{root}/{cwd}"))),
        Some(_) => Err("cwd is not a string".into()),
    }
}

/// `readEnv`: on Windows, also a name spelled in another case
pub(in crate::native::tasks::orchestrator) fn read_env<'e>(
    env: &'e HashMap<String, String>,
    name: &str,
    windows: bool,
) -> Result<Option<&'e String>, PlanError> {
    if let Some(value) = env.get(name) {
        return Ok(Some(value));
    }
    if !windows {
        return Ok(None);
    }
    let upper = name.to_uppercase();
    let mut found = env.iter().filter(|(key, _)| key.to_uppercase() == upper);
    match (found.next(), found.next()) {
        (None, _) => Ok(None),
        (Some((_, value)), None) => Ok(Some(value)),
        // JS reads the first set, which a map doesn't keep
        _ => Err(PlanError::Unread(format!(
            "The env spells {name} in more than one case"
        ))),
    }
}

/// npm-run-path's `env` on Windows, where path-key picks `PATH`'s spelling
fn npm_run_path_env_windows(
    cwd: &str,
    env: &HashMap<String, String>,
    exec_path: &str,
) -> Result<HashMap<String, String>, PlanError> {
    let keys: Vec<&String> = env.keys().filter(|k| k.to_uppercase() == "PATH").collect();
    // path-key takes the last set, which a map doesn't keep
    if keys.len() > 1 {
        return Err("The env spells PATH in more than one case".into());
    }
    let key = keys
        .first()
        .map_or_else(|| "Path".to_string(), |k| k.to_string());
    if win32::is_device_path(cwd) || win32::is_device_path(exec_path) {
        return Err("Node versions resolve a \\\\?\\ or \\\\.\\ path differently".into());
    }
    let unresolved = || {
        PlanError::from("npm-run-path resolves a path without a drive against the process's cwd")
    };
    let mut entries = vec![];
    let mut dir = win32::resolve(&[cwd]).ok_or_else(unresolved)?;
    loop {
        entries.push(win32::join(&[&dir, "node_modules/.bin"]));
        let parent = win32::resolve(&[&dir, ".."]).ok_or_else(unresolved)?;
        if parent == dir {
            break;
        }
        dir = parent;
    }
    entries.push(win32::resolve(&[cwd, exec_path, ".."]).ok_or_else(unresolved)?);
    entries.push(env.get(&key).cloned().unwrap_or_default());
    let mut env = env.clone();
    env.insert(key, entries.join(";"));
    Ok(env)
}

/// npm-run-path's `env`: the `node_modules/.bin` folders from `cwd` up, then
/// the running node's folder, before `PATH`
fn npm_run_path_env(
    cwd: &str,
    env: &HashMap<String, String>,
    exec_path: &str,
) -> HashMap<String, String> {
    let mut entries = vec![];
    let mut dir = normalize(cwd);
    if dir.len() > 1 {
        dir = dir.trim_end_matches('/').to_string();
    }
    loop {
        entries.push(normalize(&format!("{dir}/node_modules/.bin")));
        let parent = normalize(&format!("{dir}/.."));
        let parent = if parent.len() > 1 {
            parent.trim_end_matches('/').to_string()
        } else {
            parent
        };
        if parent == dir {
            break;
        }
        dir = parent;
    }
    entries.push(normalize(&format!("{exec_path}/..")));
    // An unset `PATH` joins as an empty entry
    entries.push(env.get("PATH").cloned().unwrap_or_default());
    let mut env = env.clone();
    env.insert("PATH".into(), entries.join(":"));
    env
}

/// `runCommands`' `env()`: `processEnv`, built the first time it is read
struct LazyEnv<'a, 'c> {
    options: &'a Object,
    cwd: &'a str,
    cx: RefCell<&'a mut PlanContext<'c>>,
    built: OnceCell<HashMap<String, String>>,
}

impl LazyEnv<'_, '_> {
    fn get(&self) -> Result<&HashMap<String, String>, PlanError> {
        if let Some(env) = self.built.get() {
            return Ok(env);
        }
        let env = process_env(self.options, self.cwd, &mut self.cx.borrow_mut())?;
        Ok(self.built.get_or_init(|| env))
    }

    fn into_env(self) -> Result<HashMap<String, String>, PlanError> {
        match self.built.into_inner() {
            Some(env) => Ok(env),
            None => process_env(self.options, self.cwd, self.cx.into_inner()),
        }
    }
}

/// `processEnv`
fn process_env(
    options: &Object,
    cwd: &str,
    cx: &mut PlanContext,
) -> Result<HashMap<String, String>, PlanError> {
    let mut local = if cx.windows {
        npm_run_path_env_windows(cwd, &cx.base_env, cx.exec_path)?
    } else if cwd.starts_with('/') {
        npm_run_path_env(cwd, &cx.base_env, cx.exec_path)
    } else {
        return Err("npm-run-path resolves a relative cwd against the process's own".into());
    };
    let env_file = options.get("envFile").filter(|f| f.truthy());
    if let Some(env_file) = env_file
        && read_env(&cx.base_env, "NX_LOAD_DOT_ENV_FILES", cx.windows)?.map(String::as_str)
            != Some("false")
    {
        let JsValue::String(file) = env_file else {
            return Err("envFile is not a string".into());
        };
        if file.starts_with('~') {
            return Err("dotenv reads a leading ~ as the home directory".into());
        }
        let file = Path::new(file);
        let thrown = |e| match e {
            DotEnvError::Fs(message) => PlanError::thrown(JsError::error(message)),
            DotEnvError::Other(e) => PlanError::Unread(format!("{e:#}")),
        };
        cx.dotenv.unload(file, &mut local).map_err(thrown)?;
        let undefined: Vec<&str> = UNDEFINED_WHEN_UNSET
            .into_iter()
            .filter(|key| !cx.base_env.contains_key(*key))
            .collect();
        let mut env = WithUndefined {
            vars: &mut local,
            undefined: &undefined,
        };
        cx.dotenv.load_file(file, &mut env).map_err(thrown)?;
    }
    let mut env = local.clone();
    match options.get("env") {
        None | Some(JsValue::Null) => {}
        Some(JsValue::Object(vars)) => {
            for (key, value) in vars.entries() {
                let JsValue::String(value) = value else {
                    return Err("An env value is not a string".into());
                };
                env.insert(key, value.clone());
            }
        }
        Some(_) => return Err("env is not an object".into()),
    }
    for key in ["PATH", "Path"] {
        if let Some(value) = local.get(key).filter(|v| !v.is_empty()) {
            env.insert(key.into(), value.clone());
        }
    }
    if let Some(color) = options.get("color").filter(|c| c.truthy()) {
        env.insert("FORCE_COLOR".into(), color.template());
    }
    env.remove("NX_PREFIX_OUTPUT");
    Ok(env)
}

/// What `normalizeArgs` adds to the options
struct ArgsOptions {
    args: Option<String>,
    unparsed: Vec<String>,
    unparsed_args: Object,
    unknown: Object,
    parsed_args: Object,
}

impl ArgsOptions {
    /// `droppedUnknownOptions`
    fn dropped_unknown_options(&self) -> Vec<String> {
        let unparsed_keys = self.unparsed_args.keys();
        self.unknown
            .entries()
            .filter(|(key, value)| {
                matches!(value, JsValue::Object(_) | JsValue::Array(_))
                    && !unparsed_keys
                        .iter()
                        .any(|u| u.starts_with(&format!("{key}.")))
            })
            .map(|(key, _)| key)
            .collect()
    }

    /// `unknownOptionsToArgsArray`
    fn unknown_options_args(&self) -> Vec<String> {
        self.unknown
            .entries()
            .filter(|(_, value)| {
                !matches!(
                    value,
                    JsValue::Object(_) | JsValue::Array(_) | JsValue::Null
                )
            })
            .map(|(key, value)| {
                wrap_arg_into_quotes_if_needed(&format!("--{key}={}", value.template()))
            })
            .collect()
    }

    /// `unparsedOptionsToArgsArray`
    fn unparsed_options_args(&self) -> Vec<String> {
        rejoin_quoted_fragments(self.filter_prop_keys_from_unparsed_options())
            .iter()
            .map(|arg| wrap_arg_into_quotes_if_needed(arg))
            .collect()
    }

    /// `filterPropKeysFromUnParsedOptions`
    fn filter_prop_keys_from_unparsed_options(&self) -> Vec<String> {
        let mut kept = vec![];
        let mut index = 0;
        while index < self.unparsed.len() {
            let element = &self.unparsed[index];
            match element.strip_prefix("--") {
                Some(key) if element.contains('=') => {
                    let name = key.split('=').next().unwrap_or("");
                    if !PROP_KEYS.contains(&name.split('.').next().unwrap_or("")) {
                        kept.push(element.clone());
                    }
                }
                Some(key) if PROP_KEYS.contains(&key) => {
                    let value = self.parsed_args.get(key).filter(|v| v.truthy());
                    if let (Some(value), Some(next)) = (value, self.unparsed.get(index + 1))
                        && *next == value.template()
                    {
                        index += 1;
                    }
                }
                _ => kept.push(element.clone()),
            }
            index += 1;
        }
        kept
    }
}

/// `interpolateArgsIntoCommand`
fn interpolate_args_into_command(
    command: &str,
    opts: &ArgsOptions,
    forward_all_args: bool,
    env: &LazyEnv,
) -> Result<String, PlanError> {
    if command.contains("{args.") && command.contains("{args}") {
        return Err(PlanError::thrown(JsError::error(
            "Command should not contain both {args} and {args.*} values. Please choose one to use.",
        )));
    }
    if command.contains("{args.") {
        return resolve_tokens(command, &opts.parsed_args, env);
    }
    if command.contains("{args}") {
        let args = [opts.unknown_options_args(), opts.unparsed_options_args()].concat();
        let replacement = format!("{} {}", args.join(" "), opts.args.as_deref().unwrap_or(""));
        return Ok(replace_all(command, "{args}", &replacement));
    }
    if !forward_all_args {
        return Ok(command.to_string());
    }
    let mut args = String::new();
    let unknown = opts.unknown_options_args().join(" ");
    if !unknown.is_empty() {
        args.push(' ');
        args.push_str(&unknown);
    }
    if let Some(extra) = opts.args.as_deref().filter(|a| !a.is_empty()) {
        args.push(' ');
        args.push_str(extra);
    }
    if !opts.unparsed.is_empty() {
        let unparsed = opts.unparsed_options_args();
        if !unparsed.is_empty() {
            args.push(' ');
            args.push_str(&unparsed.join(" "));
        }
    }
    Ok(format!("{command}{args}"))
}

/// `command.replace(/pattern/g, replacement)`, with the `$` patterns a
/// replacement string takes
fn replace_all(command: &str, pattern: &str, replacement: &str) -> String {
    let mut out = String::new();
    let mut last = 0;
    for (start, matched) in command.match_indices(pattern) {
        out.push_str(&command[last..start]);
        let end = start + matched.len();
        let mut chars = replacement.chars().peekable();
        while let Some(c) = chars.next() {
            if c != '$' {
                out.push(c);
                continue;
            }
            match chars.peek() {
                Some('$') => out.push('$'),
                Some('&') => out.push_str(matched),
                Some('`') => out.push_str(&command[..start]),
                Some('\'') => out.push_str(&command[end..]),
                _ => {
                    out.push('$');
                    continue;
                }
            }
            chars.next();
        }
        last = end;
    }
    out.push_str(&command[last..]);
    out
}

/// `rejoinQuotedFragments`
fn rejoin_quoted_fragments(args: Vec<String>) -> Vec<String> {
    let mut result = vec![];
    let mut i = 0;
    while i < args.len() {
        let arg = &args[i];
        let quote = arg
            .chars()
            .next()
            .filter(|c| arg.len() > 1 && (*c == '\'' || *c == '"'));
        match quote {
            Some(quote) if !arg.ends_with(quote) => {
                let mut fragments = vec![arg.clone()];
                let mut found = false;
                i += 1;
                while i < args.len() {
                    fragments.push(args[i].clone());
                    i += 1;
                    if fragments.last().is_some_and(|f| f.ends_with(quote)) {
                        found = true;
                        break;
                    }
                }
                if found {
                    result.push(fragments.join(" "));
                } else {
                    result.extend(fragments);
                }
            }
            _ => {
                result.push(arg.clone());
                i += 1;
            }
        }
    }
    result
}

/// `needsShellQuoting`
fn needs_shell_quoting(s: &str) -> bool {
    s.chars()
        .any(|c| "|&;<>()$`\\!\"'*?[]{}~#".contains(c) || is_js_whitespace(c))
}

/// `isAlreadyQuoted`
fn is_already_quoted(s: &str) -> bool {
    s.len() >= 2
        && ((s.starts_with('\'') && s.ends_with('\'')) || (s.starts_with('"') && s.ends_with('"')))
}

/// `wrapArgIntoQuotesIfNeeded`
fn wrap_arg_into_quotes_if_needed(arg: &str) -> String {
    if let Some((key, value)) = arg.split_once('=') {
        if key.starts_with("--") && needs_shell_quoting(value) && !is_already_quoted(value) {
            return format!("{key}=\"{}\"", value.replace('"', "\\\""));
        }
        return arg.to_string();
    }
    if needs_shell_quoting(arg) && !is_already_quoted(arg) {
        return format!("\"{}\"", arg.replace('"', "\\\""));
    }
    arg.to_string()
}

/// tokens.ts' `resolveTokens` for `{args.*}`, whose fallbacks can read `env.*`
fn resolve_tokens(
    template: &str,
    parsed_args: &Object,
    env: &LazyEnv,
) -> Result<String, PlanError> {
    let windows = env.cx.borrow().windows;
    let scope = ArgsScope {
        parsed_args,
        env,
        windows,
    };
    let nodes = parse_tokens(template, &scope).map_err(|e| match e {
        TokenError::UnusedFallback(message) => PlanError::thrown(JsError::error(message)),
        TokenError::TooDeep => PlanError::Unread(e.to_string()),
    })?;
    render_tokens(&nodes, &scope)
}

struct ArgsScope<'a, 'e, 'c> {
    parsed_args: &'a Object,
    env: &'a LazyEnv<'e, 'c>,
    windows: bool,
}

impl Scope for ArgsScope<'_, '_, '_> {
    type Error = PlanError;

    // `{env.X}` is no `args` token; only a fallback reads the env
    fn is_token(&self, name: &str, _: Option<&str>) -> bool {
        name == "args"
    }

    fn text(&self, name: &str, path: Option<&str>, _: &str) -> Result<Option<String>, PlanError> {
        let value = match path {
            Some(path) if name == "env" => {
                read_env(self.env.get()?, path, self.windows)?.map(|v| JsValue::String(v.clone()))
            }
            Some(path) => self.parsed_args.get(path).cloned(),
            None => None,
        };
        Ok(value
            .filter(|v| !matches!(v, JsValue::Null) && *v != JsValue::String(String::new()))
            .map(|v| v.template()))
    }

    fn no_value(&self, _: &str) -> Result<String, PlanError> {
        Ok(String::new())
    }
}

// Its cases spell unix paths
#[cfg(all(test, unix))]
mod tests;
