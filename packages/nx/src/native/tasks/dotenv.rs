//! dotenv 16.4.7's `parse` and dotenv-expand 12.0.3's `expand`, as
//! `loadAndExpandDotEnvFile` runs them, quirks included. Not replicated: names
//! on `Object.prototype`, such as `$toString`, expand here as unset ones do,
//! where JS reads the inherited property. With `DOTENV_KEY` set, dotenv reads
//! a `.vault` file instead, which loads here refuse, and warns when it is missing.

use std::collections::{HashMap, HashSet};
use std::hash::{BuildHasher, RandomState};
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use std::time::SystemTime;

use regex_automata::meta::Regex;
use regex_automata::{Anchored, Input};

use super::js_value;

/// String keys in a JS object's order
pub type JsObject = js_value::JsObject<String>;

/// JS's `\s`
const JS_SPACE: &str = r"[\t\n\x0B\x0C\r \xA0\x{1680}\x{2000}-\x{200A}\x{2028}\x{2029}\x{202F}\x{205F}\x{3000}\x{FEFF}]";

/// dotenv's `LINE` without its `^`, which `parse` checks. Its `$` takes the line's end,
/// which only moves where the next search starts.
static LINE: LazyLock<Regex> = LazyLock::new(|| {
    let pattern = concat!(
        r"\s*(?:export\s+)?([A-Za-z0-9_.-]+)(?:\s*=\s*?|:\s+?)",
        r#"(\s*'(?:\\'|[^'])*'|\s*"(?:\\"|[^"])*"|\s*`(?:\\`|[^`])*`|[^#\r\n]+)?"#,
        r"\s*(?:#[^\n\r\x{2028}\x{2029}]*)?(?:[\n\r\x{2028}\x{2029}]|\z)",
    )
    .replace(r"\s", JS_SPACE);
    Regex::new(&pattern).expect("dotenv's LINE")
});

fn is_line_terminator(c: char) -> bool {
    matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}')
}

fn is_js_space(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n' | '\x0B' | '\x0C' | '\r' | ' ' | '\u{A0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200A}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202F}'
                | '\u{205F}'
                | '\u{3000}'
                | '\u{FEFF}'
    )
}

/// Where dotenv reads and writes variables
pub trait EnvVars {
    fn var(&self, key: &str) -> Option<&str>;
    fn set_var(&mut self, key: &str, value: String);
    /// An own property, which may be undefined
    fn has(&self, key: &str) -> bool {
        self.var(key).is_some()
    }
}

/// A JS env that holds `undefined` keys as own properties without a value
pub struct WithUndefined<'a> {
    pub vars: &'a mut HashMap<String, String>,
    pub undefined: &'a [&'a str],
}

impl EnvVars for WithUndefined<'_> {
    fn var(&self, key: &str) -> Option<&str> {
        self.vars.var(key)
    }

    fn set_var(&mut self, key: &str, value: String) {
        self.vars.set_var(key, value);
    }

    fn has(&self, key: &str) -> bool {
        self.vars.contains_key(key) || self.undefined.contains(&key)
    }
}

impl EnvVars for HashMap<String, String> {
    fn var(&self, key: &str) -> Option<&str> {
        self.get(key).map(String::as_str)
    }

    fn set_var(&mut self, key: &str, value: String) {
        self.insert(key.to_string(), value);
    }
}

/// dotenv's `parse`
pub fn parse(src: &str) -> JsObject {
    let lines = src.replace("\r\n", "\n").replace('\r', "\n");
    let mut obj = JsObject::default();
    let mut from = 0;
    let mut caps = LINE.create_captures();
    while from < lines.len() {
        // `^` in multiline mode: a line's start
        let Some(start) = (from..lines.len())
            .filter(|&i| lines.is_char_boundary(i))
            .find(|&i| {
                i == 0
                    || lines[..i]
                        .chars()
                        .next_back()
                        .is_some_and(is_line_terminator)
            })
        else {
            break;
        };
        let input = Input::new(&lines).range(start..).anchored(Anchored::Yes);
        LINE.search_captures(&input, &mut caps);
        let Some(m) = caps.get_match() else {
            from = start + lines[start..].chars().next().map_or(1, char::len_utf8);
            continue;
        };
        from = m.end();
        let key = &lines[caps.get_group(1).expect("a key").range()];
        let value = caps
            .get_group(2)
            .map_or("", |span| &lines[span.range()])
            .trim_matches(is_js_space);
        let maybe_quote = value.chars().next();
        let mut value = strip_quotes(value);
        if maybe_quote == Some('"') {
            value = value.replace("\\n", "\n").replace("\\r", "\r");
        }
        // Setting `__proto__` on a JS object sets nothing
        if key != "__proto__" {
            obj.set(key, value);
        }
    }
    obj
}

/// `value.replace(/^(['"`])([\s\S]*)\1$/mg, '$2')`
fn strip_quotes(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    let mut copied = 0;
    let mut from = 0;
    while from < value.len() {
        let line_start = (from..value.len())
            .filter(|&i| value.is_char_boundary(i))
            .find(|&i| {
                i == 0
                    || value[..i]
                        .chars()
                        .next_back()
                        .is_some_and(is_line_terminator)
            });
        let Some(start) = line_start else { break };
        let quote = value[start..]
            .chars()
            .next()
            .filter(|c| matches!(c, '\'' | '"' | '`'));
        // The greedy `[\s\S]*` ends at the last quote that ends a line
        let end = quote.and_then(|q| {
            value[start + 1..]
                .char_indices()
                .map(|(i, c)| (start + 1 + i, c))
                .rfind(|&(i, c)| {
                    c == q && value[i + 1..].chars().next().is_none_or(is_line_terminator)
                })
                .map(|(i, _)| i)
        });
        match end {
            Some(end) => {
                out.push_str(&value[copied..start]);
                out.push_str(&value[start + 1..end]);
                copied = end + 1;
                from = end + 1;
            }
            None => from = start + value[start..].chars().next().map_or(1, char::len_utf8),
        }
    }
    out.push_str(&value[copied..]);
    out
}

/// dotenv-expand's `expand`: expands `parsed` and writes it to `env`
pub fn expand(parsed: &mut JsObject, env: &mut impl EnvVars) -> anyhow::Result<()> {
    let mut running = HashMap::new();
    for key in parsed.keys() {
        let raw = parsed.get(&key).cloned().unwrap_or_default();
        let value = match env.var(&key) {
            Some(set) if !set.is_empty() && set != raw => set.to_string(),
            _ => expand_value(&raw, &*env, &running).ok_or_else(|| {
                anyhow::anyhow!("Expanding {key} from its dotenv files never ends")
            })?,
        };
        let value = value.replace("\\$", "$");
        parsed.set(&key, value.clone());
        running.insert(key, value);
    }
    for (key, value) in parsed.entries() {
        env.set_var(&key, value.to_string());
    }
    Ok(())
}

/// None where dotenv-expand loops forever, as a `$&` in a value can make it
fn expand_value(
    value: &str,
    env: &impl EnvVars,
    running: &HashMap<String, String>,
) -> Option<String> {
    // `{ ...runningParsed, ...processEnv }`
    let lookup = |key: &str| match env.has(key) {
        true => env.var(key),
        false => running.get(key).map(String::as_str),
    };
    let mut result = value.to_string();
    // Hashes, as a value can double on each pass
    let state = RandomState::new();
    let mut seen = HashSet::new();
    let mut passes = 0;
    while let Some((start, end, expression)) = find_reference(&result) {
        passes += 1;
        if passes > MAX_PASSES {
            return None;
        }
        seen.insert(state.hash_one(&result));
        let template = result[start..end].to_string();
        let splitter = operator(&expression);
        // `split(null)` and `join(null)` use the string "null"
        let separator = splitter.unwrap_or("null");
        let mut parts = expression.split(separator);
        let key = parts.next().unwrap_or_default();
        let rest = parts.collect::<Vec<_>>().join(separator);
        let (default, value) = if matches!(splitter, Some(":+" | "+")) {
            let default = if lookup(key).is_some_and(|v| !v.is_empty()) {
                rest
            } else {
                String::new()
            };
            (default, None)
        } else {
            (rest, lookup(key))
        };
        let replacement = match value.filter(|v| !v.is_empty()) {
            Some(value) if !seen.contains(&state.hash_one(value)) => value.to_string(),
            _ => default,
        };
        result = replace_first(&result, &template, &replacement)?;
        if running.get(key) == Some(&result) {
            break;
        }
    }
    Some(result)
}

/// Each pass replaces one reference
const MAX_PASSES: usize = 10_000;

/// V8's longest string, in UTF-16 units, which never outnumber UTF-8 bytes
#[cfg(not(test))]
const MAX_STRING_LENGTH: usize = (1 << 29) - 24;
/// Tests reach the limit without allocating hundreds of MB
#[cfg(test)]
const MAX_STRING_LENGTH: usize = 1 << 20;

/// The first `${...}` or `$NAME` with no backslash before it: its span and expression
fn find_reference(s: &str) -> Option<(usize, usize, String)> {
    let bytes = s.as_bytes();
    let word_start = |b: u8| b.is_ascii_alphabetic() || b == b'_';
    for i in 0..bytes.len() {
        if bytes[i] != b'$' || (i > 0 && bytes[i - 1] == b'\\') {
            continue;
        }
        match bytes.get(i + 1) {
            Some(b'{') => {
                let len = bytes[i + 2..].iter().position(|&b| b == b'{' || b == b'}');
                if let Some(len) = len.filter(|&len| len > 0 && bytes[i + 2 + len] == b'}') {
                    return Some((i, i + 3 + len, s[i + 2..i + 2 + len].to_string()));
                }
            }
            Some(&b) if word_start(b) => {
                let len = bytes[i + 1..]
                    .iter()
                    .position(|&b| !(b.is_ascii_alphanumeric() || b == b'_'))
                    .unwrap_or(bytes.len() - i - 1);
                return Some((i, i + 1 + len, s[i + 1..i + 1 + len].to_string()));
            }
            _ => {}
        }
    }
    None
}

/// The first of `:+`, `+`, `:-` or `-`, as `/(:\+|\+|:-|-)/` finds it
fn operator(expression: &str) -> Option<&'static str> {
    (0..expression.len()).find_map(|i| {
        let rest = &expression.as_bytes()[i..];
        [":+", "+", ":-", "-"]
            .into_iter()
            .find(|op| rest.starts_with(op.as_bytes()))
    })
}

/// `String.prototype.replace` with a string pattern: the first match only, with
/// `$$`, `$&`, `` $` `` and `$'` in the replacement. None where JS throws
fn replace_first(s: &str, pattern: &str, replacement: &str) -> Option<String> {
    let Some(at) = s.find(pattern) else {
        return Some(s.to_string());
    };
    let parts = replacement_parts(s, at, pattern, replacement);
    let len = s.len() - pattern.len() + parts.iter().map(|p| p.len()).sum::<usize>();
    if len > MAX_STRING_LENGTH {
        return None;
    }
    let mut out = String::with_capacity(len);
    out.push_str(&s[..at]);
    parts.into_iter().for_each(|p| out.push_str(p));
    out.push_str(&s[at + pattern.len()..]);
    Some(out)
}

/// What `replacement`'s `$$`, `$&`, `` $` `` and `$'` write for the match at `at`
fn replacement_parts<'a>(
    s: &'a str,
    at: usize,
    pattern: &'a str,
    replacement: &'a str,
) -> Vec<&'a str> {
    let mut parts = vec![];
    let mut rest = replacement;
    while let Some(i) = rest.find('$') {
        let (literal, tail) = rest.split_at(i);
        parts.push(literal);
        parts.push(match tail.as_bytes().get(1) {
            Some(b'$') => "$",
            Some(b'&') => pattern,
            Some(b'`') => &s[..at],
            Some(b'\'') => &s[at + pattern.len()..],
            _ => {
                parts.push("$");
                rest = &tail[1..];
                continue;
            }
        });
        rest = &tail[2..];
    }
    parts.push(rest);
    parts
}

/// dotenv's `config` with these files' variables, then `expand`
fn apply(files: &[JsObject], env: &mut impl EnvVars) -> anyhow::Result<()> {
    let mut parsed = JsObject::default();
    for (key, value) in files.iter().flat_map(JsObject::entries) {
        if !parsed.contains(&key) {
            parsed.set(&key, value.to_string());
        }
    }
    for (key, value) in parsed.entries() {
        if !env.has(&key) {
            env.set_var(&key, value.to_string());
        }
    }
    expand(&mut parsed, env)
}

pub type Signature = (Option<SystemTime>, u64, u64);

fn signature(path: &Path) -> std::io::Result<Option<Signature>> {
    match std::fs::metadata(path) {
        Ok(meta) => {
            #[cfg(unix)]
            let ino = std::os::unix::fs::MetadataExt::ino(&meta);
            #[cfg(not(unix))]
            let ino = 0;
            Ok(Some((meta.modified().ok(), meta.len(), ino)))
        }
        // As Node's `throwIfNoEntry: false` reads them
        Err(e) if matches!(e.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) => Ok(None),
        Err(e) => Err(e),
    }
}

/// Why a required dotenv file did not load
#[derive(Debug)]
pub enum DotEnvError {
    /// The fs error JS throws, as Node words it
    Fs(String),
    Other(anyhow::Error),
}

impl std::fmt::Display for DotEnvError {
    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        match self {
            DotEnvError::Fs(message) => f.write_str(message),
            DotEnvError::Other(e) => write!(f, "{e:#}"),
        }
    }
}

impl std::error::Error for DotEnvError {}

impl From<anyhow::Error> for DotEnvError {
    fn from(e: anyhow::Error) -> Self {
        DotEnvError::Other(e)
    }
}

/// Node's message for an fs error, such as `ENOENT: no such file or directory, open 'x'`
pub(crate) fn node_fs_error(e: std::io::Error, syscall: &str, path: &Path) -> DotEnvError {
    let known = match e.kind() {
        ErrorKind::NotFound => Some(("ENOENT", "no such file or directory")),
        ErrorKind::NotADirectory => Some(("ENOTDIR", "not a directory")),
        ErrorKind::PermissionDenied if cfg!(unix) && e.raw_os_error() == Some(13) => {
            Some(("EACCES", "permission denied"))
        }
        _ => None,
    };
    match known {
        Some((code, text)) => {
            DotEnvError::Fs(format!("{code}: {text}, {syscall} '{}'", path.display()))
        }
        None => DotEnvError::Other(anyhow::anyhow!("Cannot {syscall} {}: {e}", path.display())),
    }
}

/// Parsed dotenv files, read again when a stat shows a change
#[derive(Default)]
pub struct DotEnvFiles {
    parsed: HashMap<PathBuf, (Signature, JsObject)>,
    /// `DOTENV_KEY` is set, so dotenv would read a `.vault` file where one exists
    vault_key: bool,
}

impl DotEnvFiles {
    pub fn new(process_env: &HashMap<String, String>) -> Self {
        Self {
            parsed: HashMap::new(),
            // Windows reads env names in any case; any spelling refuses
            vault_key: process_env.iter().any(|(name, key)| {
                (name == "DOTENV_KEY" || cfg!(windows) && name.eq_ignore_ascii_case("DOTENV_KEY"))
                    && !key.is_empty()
            }),
        }
    }

    /// dotenv's `config` decrypts `file`'s vault instead, which this does not
    fn refuse_vault(&self, file: &Path) -> anyhow::Result<()> {
        if !self.vault_key {
            return Ok(());
        }
        let vault = if file.to_string_lossy().ends_with(".vault") {
            file.to_path_buf()
        } else {
            let mut vault = file.as_os_str().to_owned();
            vault.push(".vault");
            PathBuf::from(vault)
        };
        if vault.exists() {
            anyhow::bail!(
                "DOTENV_KEY is set and {} exists: NX_NATIVE_EXPERIMENT does not decrypt dotenv vaults",
                vault.display()
            );
        }
        Ok(())
    }

    /// A file's variables; none when it is missing or unreadable, as dotenv skips it
    fn read(&mut self, path: &Path) -> Option<JsObject> {
        let signature = signature(path).ok().flatten();
        if let Some(signature) = signature
            && let Some((cached, parsed)) = self.parsed.get(path)
            && *cached == signature
        {
            return Some(parsed.clone());
        }
        let bytes = std::fs::read(path).ok()?;
        let parsed = parse(&String::from_utf8_lossy(&bytes));
        if let Some(signature) = signature {
            self.parsed
                .insert(path.to_path_buf(), (signature, parsed.clone()));
        }
        Some(parsed)
    }

    /// `loadAndExpandDotEnvFile(files, env)`: the first file to set a key wins,
    /// and `env` wins over them all
    pub fn load(&mut self, files: &[PathBuf], env: &mut impl EnvVars) -> anyhow::Result<()> {
        // dotenv is given the files that exist
        if let Some(last) = files.iter().rfind(|f| f.exists()) {
            self.refuse_vault(last)?;
        }
        let parsed: Vec<JsObject> = files.iter().filter_map(|f| self.read(f)).collect();
        apply(&parsed, env)
    }

    /// `loadEnvVarsFile`'s `loadAndExpandDotEnvFile(file, env)`, which fails
    /// when `file` is missing, but loads nothing from one it cannot read
    pub fn load_file(&mut self, file: &Path, env: &mut impl EnvVars) -> Result<(), DotEnvError> {
        self.refuse_vault(file)?;
        let parsed = match signature(file) {
            Ok(Some(_)) => self.read(file).unwrap_or_default(),
            // dotenv reads it anyway
            _ => match std::fs::read(file) {
                Ok(bytes) => parse(&String::from_utf8_lossy(&bytes)),
                Err(e) => return Err(node_fs_error(e, "open", file)),
            },
        };
        Ok(apply(&[parsed], env)?)
    }

    /// `unloadDotEnvFile`: removes the variables `file` would set to the same value
    pub fn unload(
        &mut self,
        file: &Path,
        env: &mut HashMap<String, String>,
    ) -> Result<(), DotEnvError> {
        match signature(file) {
            Ok(Some(_)) => {}
            Ok(None) => return Ok(()),
            Err(e) => return Err(node_fs_error(e, "stat", file)),
        }
        let mut loaded = HashMap::new();
        self.load(&[file.to_path_buf()], &mut loaded)?;
        for (key, value) in loaded {
            if env.get(&key) == Some(&value) {
                env.remove(&key);
            }
        }
        Ok(())
    }

    /// The root dotenv files' stats, which key `getRootUnloadedEnv`
    pub fn root_signature(root: &Path) -> Option<Vec<Option<Signature>>> {
        ROOT_DOT_ENV_FILES
            .iter()
            .map(|file| signature(&root.join(file)))
            .collect::<std::io::Result<_>>()
            .ok()
    }
}

/// What Nx loads into its own env on start
pub const ROOT_DOT_ENV_FILES: [&str; 3] = [".env", ".local.env", ".env.local"];

#[cfg(test)]
mod tests;
