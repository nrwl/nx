//! run-commands' `planPlainCommands`, for input its port reads exactly. Other
//! input, such as `args` yargs must parse, is left to JS.

use std::collections::HashMap;
use std::convert::Infallible;
use std::path::Path;

use super::output_style::CommandStyle;
use super::run_commands::CommandsPlan;
use crate::native::tasks::dotenv::DotEnvFiles;
use crate::native::tasks::executor_options::OBJECT_PROTOTYPE;
use crate::native::tasks::js_value::{JsObject, JsValue, is_js_whitespace};
use crate::native::tasks::orchestrator::tokens::{Scope, parse_tokens, render_tokens};

type Object = JsObject<JsValue>;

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
    pub root: &'a str,
    /// `getEnvVariablesForTask`'s env for the task
    pub base_env: HashMap<String, String>,
    /// `process.execPath`
    pub exec_path: &'a str,
    pub color_supported: bool,
    pub dotenv: &'a mut DotEnvFiles,
}

struct Command {
    command: String,
    forward_all_args: Option<JsValue>,
    style: CommandStyle,
}

/// `planPlainCommands(options)`, with `usePty` and `streamOutput` off. An
/// error is JS's `undefined` or its throw, or input left to JS.
pub fn plan_plain_commands(options: &Object, cx: &mut PlanContext) -> Result<CommandsPlan, String> {
    if cfg!(windows) {
        return Err("Windows runs commands through JS".into());
    }
    let cwd = calculate_cwd(options.get("cwd"), cx.root)?;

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
            _ => return Err("Neither command nor commands is set".into()),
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
    // `parseArgs` reads `args` with yargs, which matters only to these, and to
    // a prop key `filterPropKeysFromUnParsedOptions` finds no other value for
    let prop_key_from_args = |a: &String| {
        a.strip_prefix("--").is_some_and(|key| {
            !key.contains('=') && PROP_KEYS.contains(&key) && !unparsed_args.contains(key)
        })
    };
    if args.as_deref().is_some_and(|a| !a.is_empty())
        && (!unknown.is_empty()
            || commands.iter().any(|c| c.command.contains("{args."))
            || unparsed
                .iter()
                .any(|a| a == "--no-color" || a == "--no-parallel" || prop_key_from_args(a)))
    {
        return Err("JS parses args with yargs".into());
    }
    let mut parsed_args = unknown.clone();
    for (key, value) in unparsed_args.entries() {
        parsed_args.set(&key, value.clone());
    }
    let opts = ArgsOptions {
        args,
        unparsed,
        unparsed_args,
        unknown,
        parsed_args,
    };

    // `runCommands` builds no env for no commands
    let env = if commands.is_empty() {
        HashMap::new()
    } else {
        process_env(options, &cwd, cx)?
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
    if forwards_unknown_options && opts.drops_unknown_options() {
        return Err("Planning warns, which JS reports".into());
    }

    let styles: Vec<CommandStyle> = commands.iter().map(|c| c.style.clone()).collect();
    let styled = styles.iter().any(|s| {
        [&s.prefix, &s.prefix_color, &s.color, &s.bg_color]
            .iter()
            .any(|v| v.as_deref().is_some_and(|v| !v.is_empty()))
    });
    // `runCommands` warns, then throws for these
    if !parallel && (!ready_when.is_empty() || styled) {
        return Err("Only parallel commands take readyWhen or styles".into());
    }
    let dim = if cx.color_supported {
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
        prefix: None,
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

/// `calculateCwd`
fn calculate_cwd(cwd: Option<&JsValue>, root: &str) -> Result<String, String> {
    match cwd.filter(|c| c.truthy()) {
        None => Ok(root.to_string()),
        Some(JsValue::String(cwd)) if cwd.starts_with('/') => Ok(cwd.clone()),
        Some(JsValue::String(cwd)) => Ok(normalize(&format!("{root}/{cwd}"))),
        Some(_) => Err("cwd is not a string".into()),
    }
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

/// `processEnv`
fn process_env(
    options: &Object,
    cwd: &str,
    cx: &mut PlanContext,
) -> Result<HashMap<String, String>, String> {
    if !cwd.starts_with('/') {
        return Err("npm-run-path resolves a relative cwd against the process's".into());
    }
    let mut local = npm_run_path_env(cwd, &cx.base_env, cx.exec_path);
    let env_file = options.get("envFile").filter(|f| f.truthy());
    if cx.base_env.get("NX_LOAD_DOT_ENV_FILES").map(String::as_str) != Some("false")
        && let Some(env_file) = env_file
    {
        let JsValue::String(file) = env_file else {
            return Err("envFile is not a string".into());
        };
        let file = Path::new(file);
        cx.dotenv
            .unload(file, &mut local)
            .map_err(|e| e.to_string())?;
        cx.dotenv
            .load_file(file, &mut local)
            .map_err(|e| e.to_string())?;
        for key in ["NX_SKIP_NX_CACHE", "NX_TASK_TARGET_CONFIGURATION"] {
            if local.contains_key(key) && !cx.base_env.contains_key(key) {
                return Err(format!(
                    "JS leaves {key} undefined, which hides it from references in the envFile"
                ));
            }
        }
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
    /// `droppedUnknownOptions` is not empty
    fn drops_unknown_options(&self) -> bool {
        let unparsed_keys = self.unparsed_args.keys();
        self.unknown.entries().any(|(key, value)| {
            matches!(value, JsValue::Object(_) | JsValue::Array(_))
                && !unparsed_keys
                    .iter()
                    .any(|u| u.starts_with(&format!("{key}.")))
        })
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
    env: &HashMap<String, String>,
) -> Result<String, String> {
    if command.contains("{args.") && command.contains("{args}") {
        return Err(
            "Command should not contain both {args} and {args.*} values. Please choose one to use."
                .into(),
        );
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

fn is_negative_number(s: &str) -> bool {
    let Some(rest) = s.strip_prefix('-') else {
        return false;
    };
    let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    match rest.split_once('.') {
        None => digits(rest),
        Some((int, frac)) => (int.is_empty() || digits(int)) && digits(frac),
    }
}

/// yargs-parser's `setArg`, with no flags declared, no camel-case expansion
/// and no dot-notation
fn set_arg(argv: &mut Object, key: &str, value: JsValue) -> Result<(), String> {
    if OBJECT_PROTOTYPE.contains(&key) {
        return Err(format!("yargs looks '{key}' up on JS objects"));
    }
    let value = match argv.get_mut(key) {
        Some(JsValue::Array(values)) => {
            values.push(value);
            return Ok(());
        }
        Some(existing) => JsValue::Array(vec![existing.clone(), value]),
        None => value,
    };
    argv.set(key, value);
    Ok(())
}

fn push_positional(argv: &mut Object, arg: &str) {
    if let Some(JsValue::Array(positional)) = argv.get_mut("_") {
        positional.push(JsValue::String(arg.to_string()));
    }
}

/// yargs-parser's `stripQuotes`
fn strip_quotes(value: &str) -> &str {
    match value.chars().next() {
        Some(q @ ('\'' | '"')) if value.len() > 1 && value.ends_with(q) => {
            &value[1..value.len() - 1]
        }
        _ => value,
    }
}

/// `yargsParser(__unparsed__)` as `normalizeArgs` configures it
fn parse_unparsed(args: &[String]) -> Result<Object, String> {
    let mut argv = Object::default();
    argv.set("_", JsValue::Array(vec![]));
    let mut i = 0;
    while i < args.len() {
        let arg = &args[i];
        let dashes = arg.len() - arg.trim_start_matches('-').len();
        // What a JS regex's `.` reads
        let line = &arg[..arg.find(is_line_terminator).unwrap_or(arg.len())];
        if dashes == 0 || arg == "-" || is_negative_number(arg) {
            push_positional(&mut argv, arg);
        } else if dashes == 1 {
            i = parse_short_option(args, i, line, &mut argv)?;
        } else if arg == "--" {
            for rest in &args[i + 1..] {
                push_positional(&mut argv, rest);
            }
            break;
        } else if dashes >= 3 && matches!(arg[dashes..].chars().next(), None | Some('=')) {
            push_positional(&mut argv, arg);
        } else if line[2..].char_indices().skip(1).any(|(_, c)| c == '=') {
            let eq = arg.find('=').unwrap_or_default();
            let (key, value) = if eq == 2 {
                ("-", &arg[3..])
            } else {
                (&arg[2..eq], &arg[eq + 1..])
            };
            set_arg(&mut argv, key, JsValue::String(strip_quotes(value).into()))?;
        } else if let Some(key) = line.strip_prefix("--no-").filter(|k| !k.is_empty()) {
            set_arg(&mut argv, key, JsValue::Bool(false))?;
        } else if line.len() > 2 {
            let key = &line[2..];
            match args.get(i + 1) {
                Some(next) if !next.starts_with('-') || is_negative_number(next) => {
                    set_arg(&mut argv, key, JsValue::String(next.clone()))?;
                    i += 1;
                }
                _ => set_arg(&mut argv, key, JsValue::Bool(true))?,
            }
        } else {
            // `--` then a line break matches no option
            push_positional(&mut argv, arg);
        }
        i += 1;
    }
    Ok(argv)
}

fn is_line_terminator(c: char) -> bool {
    matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}')
}

/// yargs-parser's branches for `args[i]`, which has one dash; returns the
/// index of the last argument it read
fn parse_short_option(
    args: &[String],
    mut i: usize,
    line: &str,
    argv: &mut Object,
) -> Result<usize, String> {
    let arg = &args[i];
    if arg.chars().any(|c| c > '\u{FFFF}') {
        return Err(format!("JS splits '{arg}' into UTF-16 code units"));
    }
    let chars: Vec<char> = arg.chars().collect();
    let code_unit = |j: usize| chars.get(j).filter(|c| !is_line_terminator(**c));
    if code_unit(1).is_some() && chars.get(2) == Some(&'.') && code_unit(3).is_some() {
        // `-a.b=c`, if the line holds an `=` after `-a.b`
        if chars[3..]
            .iter()
            .take_while(|c| !is_line_terminator(**c))
            .skip(1)
            .any(|c| *c == '=')
        {
            // `^-([^=]+)=`, which a leading `=` fails
            if chars[1] != '=' {
                let eq = arg.find('=').unwrap_or_default();
                set_arg(argv, &arg[1..eq], JsValue::String(arg[eq + 1..].into()))?;
            }
            return Ok(i);
        }
        let key = &line[1..];
        match args.get(i + 1) {
            Some(next) if !next.starts_with('-') => {
                set_arg(argv, key, JsValue::String(next.clone()))?;
                i += 1;
            }
            _ => set_arg(argv, key, JsValue::Bool(true))?,
        }
        return Ok(i);
    }
    // A group of letters, each a flag until one takes the rest as its value
    let rest = |from: usize| chars[from..].iter().collect::<String>();
    let letters = &chars[1..chars.len() - 1];
    for (j, letter) in letters.iter().enumerate() {
        let key = letter.to_string();
        let next = rest(j + 2);
        if letters.get(j + 1) == Some(&'=') {
            set_arg(argv, &key, JsValue::String(rest(j + 3)))?;
            return Ok(i);
        }
        if next == "-" {
            set_arg(argv, &key, JsValue::String(next))?;
            continue;
        }
        if letter.is_ascii_alphabetic() && is_short_option_number(&next)
            || letters
                .get(j + 1)
                .is_some_and(|c| !c.is_ascii_alphanumeric() && *c != '_')
        {
            set_arg(argv, &key, JsValue::String(next))?;
            return Ok(i);
        }
        set_arg(argv, &key, JsValue::Bool(true))?;
    }
    let last = chars[chars.len() - 1];
    if last != '-' {
        let key = last.to_string();
        match args.get(i + 1) {
            Some(next) if !looks_like_an_option(next) || is_negative_number(next) => {
                set_arg(argv, &key, JsValue::String(next.clone()))?;
                i += 1;
            }
            _ => set_arg(argv, &key, JsValue::Bool(true))?,
        }
    }
    Ok(i)
}

/// `/^-?\d+(\.\d*)?(e-?\d+)?$/`
fn is_short_option_number(s: &str) -> bool {
    let digits = |s: &str| s.len() - s.trim_start_matches(|c: char| c.is_ascii_digit()).len();
    let s = s.strip_prefix('-').unwrap_or(s);
    let int = digits(s);
    if int == 0 {
        return false;
    }
    let mut rest = &s[int..];
    if let Some(fraction) = rest.strip_prefix('.') {
        rest = &fraction[digits(fraction)..];
    }
    if let Some(exponent) = rest.strip_prefix('e') {
        let exponent = exponent.strip_prefix('-').unwrap_or(exponent);
        let n = digits(exponent);
        if n == 0 {
            return false;
        }
        rest = &exponent[n..];
    }
    rest.is_empty()
}

/// `/^(-|--)[^-]/`
fn looks_like_an_option(s: &str) -> bool {
    let b = s.as_bytes();
    let after =
        |n: usize| b[..n].iter().all(|c| *c == b'-') && b.get(n).is_some_and(|c| *c != b'-');
    b.len() > 1 && (after(1) || after(2))
}

/// tokens.ts' `resolveTokens` for `{args.*}`, whose fallbacks can read `env.*`
fn resolve_tokens(
    template: &str,
    parsed_args: &Object,
    env: &HashMap<String, String>,
) -> Result<String, String> {
    let scope = ArgsScope { parsed_args, env };
    let nodes = parse_tokens(template, &scope)?;
    let Ok(rendered) = render_tokens(&nodes, &scope);
    Ok(rendered)
}

struct ArgsScope<'a> {
    parsed_args: &'a Object,
    env: &'a HashMap<String, String>,
}

impl Scope for ArgsScope<'_> {
    type Error = Infallible;

    // `{env.X}` is no `args` token; only a fallback reads the env
    fn is_token(&self, name: &str, _: Option<&str>) -> bool {
        name == "args"
    }

    fn text(&self, name: &str, path: Option<&str>, _: &str) -> Result<Option<String>, Infallible> {
        let value = match path {
            Some(path) if name == "env" => self.env.get(path).map(|v| JsValue::String(v.clone())),
            Some(path) => self.parsed_args.get(path).cloned(),
            None => None,
        };
        Ok(value
            .filter(|v| !matches!(v, JsValue::Null) && *v != JsValue::String(String::new()))
            .map(|v| v.template()))
    }

    fn no_value(&self, _: &str) -> Result<String, Infallible> {
        Ok(String::new())
    }
}

// Windows plans are left to JS
#[cfg(all(test, unix))]
mod tests;
