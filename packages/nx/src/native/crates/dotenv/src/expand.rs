use std::collections::{HashMap, HashSet};
use std::hash::{BuildHasher, RandomState};

use crate::{EnvVars, JsObject};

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
