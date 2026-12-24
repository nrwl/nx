//! yargs-parser 21's `parse`, with no flags declared, as run-commands calls
//! it: on `__unparsed__`, with no number parsing, dot-notation or camel-case
//! expansion, and on the `args` string, with yargs' defaults and camel-case
//! expansion.

use std::collections::HashMap;

use super::{JsError, PlanError};
use nx_js_value::OBJECT_PROTOTYPE;
use nx_js_value::{JsObject, JsValue, is_js_whitespace, string_to_number};

type Object = JsObject<JsValue>;

/// `yargsParser(__unparsed__)` as `normalizeArgs` configures it
pub(super) fn parse_unparsed(args: &[String]) -> Result<Object, PlanError> {
    Parser::new(false).parse(args)
}

/// `yargsParser(args.replace(/(^"|"$)/g, ''))` as `parseArgs` configures it
pub(super) fn parse_args_string(args: &str) -> Result<Object, PlanError> {
    let args = args.strip_prefix('"').unwrap_or(args);
    let args = args.strip_suffix('"').unwrap_or(args);
    Parser::new(true).parse(&tokenize_arg_string(args))
}

/// `tokenizeArgString`: split at spaces outside quotes, which it keeps
fn tokenize_arg_string(s: &str) -> Vec<String> {
    let mut args: Vec<String> = vec![];
    let mut i = 0;
    let mut previous = None;
    let mut opening = None;
    for c in s.trim_matches(is_js_whitespace).chars() {
        let before = previous.replace(c);
        if c == ' ' && opening.is_none() {
            if before != Some(' ') {
                i += 1;
            }
            continue;
        }
        if Some(c) == opening {
            opening = None;
        } else if (c == '\'' || c == '"') && opening.is_none() {
            opening = Some(c);
        }
        if args.len() <= i {
            args.resize(i + 1, String::new());
        }
        args[i].push(c);
    }
    args
}

struct Parser {
    argv: Object,
    /// Dot-notation, camel-case expansion, numbers and stripped quotes
    string_input: bool,
    /// `flags.aliases`, which camel-case expansion fills with one alias a key
    aliases: HashMap<String, String>,
}

impl Parser {
    fn new(string_input: bool) -> Self {
        let mut argv = Object::default();
        argv.set("_", JsValue::Array(vec![]));
        Parser {
            argv,
            string_input,
            aliases: HashMap::new(),
        }
    }

    fn parse(mut self, args: &[String]) -> Result<Object, PlanError> {
        let mut i = 0;
        while i < args.len() {
            let arg = &args[i];
            let dashes = arg.len() - arg.trim_start_matches('-').len();
            // What a JS regex's `.` reads
            let line = &arg[..arg.find(is_line_terminator).unwrap_or(arg.len())];
            if dashes == 0 || arg == "-" || is_negative_number(arg) {
                self.push_positional(arg)?;
            } else if dashes == 1 {
                i = self.parse_short_option(args, i, line)?;
            } else if arg == "--" {
                // As they are, never coerced
                if i + 1 < args.len() {
                    self.positional("argv[notFlagsArgv]")?
                        .extend(args[i + 1..].iter().map(|a| JsValue::String(a.clone())));
                }
                break;
            } else if dashes >= 3 && matches!(arg[dashes..].chars().next(), None | Some('=')) {
                self.push_positional(arg)?;
            } else if line[2..].char_indices().skip(1).any(|(_, c)| c == '=') {
                let eq = arg.find('=').unwrap_or_default();
                let (key, value) = if eq == 2 {
                    ("-", &arg[3..])
                } else {
                    (&arg[2..eq], &arg[eq + 1..])
                };
                self.set_arg(key, JsValue::String(value.into()), true)?;
            } else if let Some(key) = line.strip_prefix("--no-").filter(|k| !k.is_empty()) {
                self.set_arg(key, JsValue::Bool(false), false)?;
            } else if line.len() > 2 {
                let key = &line[2..];
                match args.get(i + 1) {
                    Some(next) if !next.starts_with('-') || is_negative_number(next) => {
                        self.set_arg(key, JsValue::String(next.clone()), self.string_input)?;
                        i += 1;
                    }
                    _ => self.set_arg(key, JsValue::Bool(true), false)?,
                }
            } else {
                // `--` then a line break matches no option
                self.push_positional(arg)?;
            }
            i += 1;
        }
        Ok(self.argv)
    }

    /// The branches for `args[i]`, which has one dash; returns the index of
    /// the last argument it read
    fn parse_short_option(
        &mut self,
        args: &[String],
        mut i: usize,
        line: &str,
    ) -> Result<usize, PlanError> {
        let arg = &args[i];
        let strip = self.string_input;
        // JS reads it by UTF-16 code units
        let units: Vec<u16> = arg.encode_utf16().collect();
        let terminates = |u: &u16| char::from_u32((*u).into()).is_some_and(is_line_terminator);
        let code_unit = |j: usize| units.get(j).is_some_and(|u| !terminates(u));
        let is = |j: usize, c: u8| units.get(j) == Some(&c.into());
        if code_unit(1) && is(2, b'.') && code_unit(3) {
            // `-a.b=c`, if the line holds an `=` after `-a.b`
            if units[3..]
                .iter()
                .take_while(|u| !terminates(u))
                .skip(1)
                .any(|&u| u == u16::from(b'='))
            {
                // `^-([^=]+)=`, which a leading `=` fails
                if !is(1, b'=') {
                    let eq = arg.find('=').unwrap_or_default();
                    self.set_arg(&arg[1..eq], JsValue::String(arg[eq + 1..].into()), strip)?;
                }
                return Ok(i);
            }
            let key = &line[1..];
            match args.get(i + 1) {
                Some(next) if !next.starts_with('-') => {
                    self.set_arg(key, JsValue::String(next.clone()), strip)?;
                    i += 1;
                }
                _ => self.set_arg(key, JsValue::Bool(true), false)?,
            }
            return Ok(i);
        }
        // A group of letters, each a flag until one takes the rest as its value
        let rest = |from: usize| String::from_utf16_lossy(&units[from..]);
        let ascii = |u: u16| u8::try_from(u).ok().filter(u8::is_ascii);
        let letters = &units[1..units.len() - 1];
        for (j, &letter) in letters.iter().enumerate() {
            let next = rest(j + 2);
            if letters.get(j + 1) == Some(&b'='.into()) {
                self.set_letter(letter, JsValue::String(rest(j + 3)), strip)?;
                return Ok(i);
            }
            if next == "-" {
                self.set_letter(letter, JsValue::String(next), strip)?;
                continue;
            }
            if ascii(letter).is_some_and(|c| c.is_ascii_alphabetic())
                && is_short_option_number(&next)
                || letters.get(j + 1).is_some_and(|&u| {
                    !ascii(u).is_some_and(|c| c.is_ascii_alphanumeric() || c == b'_')
                })
            {
                self.set_letter(letter, JsValue::String(next), strip)?;
                return Ok(i);
            }
            self.set_letter(letter, JsValue::Bool(true), false)?;
        }
        let last = units[units.len() - 1];
        if last != u16::from(b'-') {
            match args.get(i + 1) {
                Some(next) if !looks_like_an_option(next) || is_negative_number(next) => {
                    self.set_letter(last, JsValue::String(next.clone()), strip)?;
                    i += 1;
                }
                _ => self.set_letter(last, JsValue::Bool(true), false)?,
            }
        }
        Ok(i)
    }

    /// `setArg` for one letter of a group. Half a surrogate pair sets nothing:
    /// no option can name it, and the raw argument is what gets forwarded.
    fn set_letter(&mut self, unit: u16, value: JsValue, strip: bool) -> Result<(), PlanError> {
        match char::from_u32(unit.into()) {
            Some(letter) => self.set_arg(&letter.to_string(), value, strip),
            None => Ok(()),
        }
    }

    /// `argv._`, which `--_ 1` turns into a string JS then fails to push to
    fn positional(&mut self, js: &str) -> Result<&mut Vec<JsValue>, PlanError> {
        match self.argv.get_mut("_") {
            Some(JsValue::Array(positional)) => Ok(positional),
            _ => Err(PlanError::thrown(JsError::error(format!(
                "{js}.push is not a function"
            )))),
        }
    }

    fn push_positional(&mut self, arg: &str) -> Result<(), PlanError> {
        let value = self.maybe_coerce_number(arg.to_string());
        self.positional("argv._")?.push(value);
        Ok(())
    }

    /// `setArg`: sets `key`, and its camel-case alias, to `value`
    fn set_arg(&mut self, key: &str, value: JsValue, strip: bool) -> Result<(), PlanError> {
        if self.string_input && key.contains('-') {
            if key.chars().any(|c| c > '\u{FFFF}') {
                return Err(format!("JS upper-cases '{key}' by UTF-16 code units").into());
            }
            let alias: Vec<String> = key.split('.').map(camel_case).collect();
            self.add_new_alias(key, &alias.join("."));
        }
        let value = match value {
            JsValue::String(s) if strip => self.maybe_coerce_number(strip_quotes(&s).into()),
            JsValue::String(s) => self.maybe_coerce_number(s),
            value => value,
        };
        self.set_key(key, value.clone())?;
        if let Some(alias) = self.aliases.get(key).cloned() {
            self.set_key(&alias, value.clone())?;
        }
        if self.string_input
            && let Some((first, rest)) = key.split_once('.')
            && let Some(alias) = self.aliases.get(first)
        {
            let path = format!("{alias}.{rest}");
            if self.aliases.get(key) != Some(&path) {
                self.set_key(&path, value)?;
            }
        }
        Ok(())
    }

    /// `addNewAlias`
    fn add_new_alias(&mut self, key: &str, alias: &str) {
        if !self.aliases.contains_key(key) {
            self.aliases.insert(key.to_string(), alias.to_string());
        }
        if !self.aliases.contains_key(alias) {
            self.add_new_alias(alias, key);
        }
    }

    /// `maybeCoerceNumber`, for a string
    fn maybe_coerce_number(&self, s: String) -> JsValue {
        if self.string_input && looks_like_number(&s) && floor_is_safe_integer(&s) {
            JsValue::Number(string_to_number(&s))
        } else {
            JsValue::String(s)
        }
    }

    /// `setKey`: a repeated key collects its values in an array, unless the
    /// value is 1
    fn set_key(&mut self, key: &str, value: JsValue) -> Result<(), PlanError> {
        let keys: Vec<&str> = if self.string_input {
            key.split('.').collect()
        } else {
            vec![key]
        };
        if let Some(key) = keys.iter().find(|k| OBJECT_PROTOTYPE.contains(k)) {
            return Err(format!("JS looks '{key}' up on objects' prototypes").into());
        }
        let (last, path) = keys.split_last().expect("split gives a key");
        let mut o = &mut self.argv;
        for key in path {
            if !o.contains(key) {
                o.set(key, JsValue::Object(Object::default()));
            }
            let slot = o.get_mut(key).expect("set above");
            match &mut *slot {
                JsValue::Object(_) => {}
                JsValue::Array(items) => items.push(JsValue::Object(Object::default())),
                other => {
                    let old = std::mem::replace(other, JsValue::Null);
                    *other = JsValue::Array(vec![old, JsValue::Object(Object::default())]);
                }
            }
            o = match slot {
                JsValue::Object(next) => next,
                JsValue::Array(items) => match items.last_mut() {
                    Some(JsValue::Object(next)) => next,
                    _ => unreachable!("an object was just pushed"),
                },
                _ => unreachable!("made an object or an array above"),
            };
        }
        // `value === increment()`: a 1 bumps the value before it, as a count would
        if matches!(value, JsValue::Number(n) if n == 1.0) {
            let bumped = match o.get(last) {
                None | Some(JsValue::Null) => JsValue::Number(1.0),
                Some(JsValue::Number(n)) => JsValue::Number(n + 1.0),
                Some(JsValue::Bool(b)) => JsValue::Number(if *b { 2.0 } else { 1.0 }),
                Some(other) => JsValue::String(format!("{}1", other.template())),
            };
            o.set(last, bumped);
            return Ok(());
        }
        let value = match o.get_mut(last) {
            Some(JsValue::Array(values)) => {
                values.push(value);
                return Ok(());
            }
            Some(existing) => JsValue::Array(vec![existing.clone(), value]),
            None => value,
        };
        o.set(last, value);
        Ok(())
    }
}

/// `camelCase`, for a key with no astral characters
fn camel_case(s: &str) -> String {
    let lower = s.to_lowercase();
    let s = if s != lower && s != s.to_uppercase() {
        s.to_string()
    } else {
        lower
    };
    if !s.contains(['-', '_']) {
        return s;
    }
    let start = s.len() - s.trim_start_matches('-').len();
    let mut camel = String::new();
    let mut upper = false;
    for (i, c) in s.char_indices().skip(start) {
        let upper_now = std::mem::take(&mut upper);
        if i != 0 && (c == '-' || c == '_') {
            upper = true;
        } else if c != '-' && c != '_' {
            if upper_now {
                camel.extend(c.to_uppercase());
            } else {
                camel.push(c);
            }
        }
    }
    camel
}

/// `looksLikeNumber`
fn looks_like_number(s: &str) -> bool {
    let hex = s.strip_prefix("0x").or_else(|| s.strip_prefix("0X"));
    if hex.is_some_and(|h| !h.is_empty() && h.bytes().all(|b| b.is_ascii_hexdigit())) {
        return true;
    }
    if s.starts_with('0') && s[1..].chars().next().is_some_and(|c| c != '.') {
        return false;
    }
    // `/^[-]?(?:\d+(?:\.\d*)?|\.\d+)(e[-+]?\d+)?$/`
    let digits = |s: &str| s.len() - s.trim_start_matches(|c: char| c.is_ascii_digit()).len();
    let s = s.strip_prefix('-').unwrap_or(s);
    let int = digits(s);
    let mut rest = &s[int..];
    if let Some(fraction) = rest.strip_prefix('.') {
        let n = digits(fraction);
        if int == 0 && n == 0 {
            return false;
        }
        rest = &fraction[n..];
    } else if int == 0 {
        return false;
    }
    if let Some(exponent) = rest.strip_prefix('e') {
        let exponent = exponent.strip_prefix(['-', '+']).unwrap_or(exponent);
        let n = digits(exponent);
        if n == 0 {
            return false;
        }
        rest = &exponent[n..];
    }
    rest.is_empty()
}

/// `Number.isSafeInteger(Math.floor(parseFloat(s)))`, for what looks like a
/// number: `parseFloat` reads hex as its leading 0
fn floor_is_safe_integer(s: &str) -> bool {
    let n = match s.get(..2) {
        Some("0x" | "0X") => 0.0,
        _ => string_to_number(s),
    };
    let floor = n.floor();
    floor.is_finite() && floor.abs() <= 9007199254740991.0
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

/// `stripQuotes`
fn strip_quotes(value: &str) -> &str {
    match value.chars().next() {
        Some(q @ ('\'' | '"')) if value.len() > 1 && value.ends_with(q) => {
            &value[1..value.len() - 1]
        }
        _ => value,
    }
}

fn is_line_terminator(c: char) -> bool {
    matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}')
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
