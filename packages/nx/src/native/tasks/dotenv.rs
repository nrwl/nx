//! dotenv 16.4.7's `parse` and dotenv-expand 12.0.3's `expand`, as
//! `loadAndExpandDotEnvFile` runs them, quirks included. Names that JS finds on
//! `Object.prototype`, such as `$__proto__`, expand as unset ones do.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use std::time::SystemTime;

use regex_automata::meta::Regex;
use regex_automata::{Anchored, Input};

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

/// String keys in a JS object's order: array indices first, ascending, then the rest as added
#[derive(Debug, Default, Clone, PartialEq)]
pub struct JsObject {
    entries: Vec<(String, String)>,
    index: HashMap<String, usize>,
}

fn array_index(key: &str) -> Option<u32> {
    if key.is_empty() || (key.len() > 1 && key.starts_with('0')) {
        return None;
    }
    key.parse::<u32>().ok().filter(|&i| i != u32::MAX)
}

impl JsObject {
    pub fn get(&self, key: &str) -> Option<&str> {
        self.index.get(key).map(|&i| self.entries[i].1.as_str())
    }

    pub fn contains(&self, key: &str) -> bool {
        self.index.contains_key(key)
    }

    pub fn set(&mut self, key: &str, value: String) {
        match self.index.get(key) {
            Some(&i) => self.entries[i].1 = value,
            None => {
                self.index.insert(key.to_string(), self.entries.len());
                self.entries.push((key.to_string(), value));
            }
        }
    }

    pub fn keys(&self) -> Vec<String> {
        let mut indices: Vec<(u32, &str)> = self
            .entries
            .iter()
            .filter_map(|(k, _)| Some((array_index(k)?, k.as_str())))
            .collect();
        indices.sort_unstable();
        indices
            .into_iter()
            .map(|(_, k)| k)
            .chain(
                self.entries
                    .iter()
                    .map(|(k, _)| k.as_str())
                    .filter(|k| array_index(k).is_none()),
            )
            .map(str::to_string)
            .collect()
    }

    pub fn entries(&self) -> impl Iterator<Item = (String, &str)> + '_ {
        self.keys().into_iter().map(|k| {
            let v = self.get(&k).unwrap_or_default();
            (k, v)
        })
    }
}

/// Where dotenv reads and writes variables
pub trait EnvVars {
    fn var(&self, key: &str) -> Option<&str>;
    fn set_var(&mut self, key: &str, value: String);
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
        let raw = parsed.get(&key).unwrap_or_default().to_string();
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
    let lookup = |key: &str| {
        env.var(key)
            .or_else(|| running.get(key).map(String::as_str))
    };
    let mut result = value.to_string();
    let mut seen = HashSet::new();
    let mut passes = 0;
    while let Some((start, end, expression)) = find_reference(&result) {
        passes += 1;
        if passes > MAX_PASSES {
            return None;
        }
        seen.insert(result.clone());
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
            Some(value) if !seen.contains(value) => value.to_string(),
            _ => default,
        };
        result = replace_first(&result, &template, &replacement);
        if running.get(key) == Some(&result) {
            break;
        }
    }
    Some(result)
}

/// Each pass replaces one reference
const MAX_PASSES: usize = 10_000;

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
/// `$$`, `$&`, `` $` `` and `$'` in the replacement
fn replace_first(s: &str, pattern: &str, replacement: &str) -> String {
    let Some(at) = s.find(pattern) else {
        return s.to_string();
    };
    let mut out = String::with_capacity(s.len() + replacement.len());
    out.push_str(&s[..at]);
    let mut chars = replacement.chars().peekable();
    while let Some(c) = chars.next() {
        if c != '$' {
            out.push(c);
            continue;
        }
        match chars.peek() {
            Some('$') => out.push('$'),
            Some('&') => out.push_str(pattern),
            Some('`') => out.push_str(&s[..at]),
            Some('\'') => out.push_str(&s[at + pattern.len()..]),
            _ => {
                out.push('$');
                continue;
            }
        }
        chars.next();
    }
    out.push_str(&s[at + pattern.len()..]);
    out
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
        if env.var(&key).is_none() {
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
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

/// Parsed dotenv files, read again when a stat shows a change
#[derive(Default)]
pub struct DotEnvFiles {
    parsed: HashMap<PathBuf, (Signature, JsObject)>,
}

impl DotEnvFiles {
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
        let parsed: Vec<JsObject> = files.iter().filter_map(|f| self.read(f)).collect();
        apply(&parsed, env)
    }

    /// `unloadDotEnvFile`: removes the variables `file` would set to the same value
    pub fn unload(&mut self, file: &Path, env: &mut HashMap<String, String>) -> anyhow::Result<()> {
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
