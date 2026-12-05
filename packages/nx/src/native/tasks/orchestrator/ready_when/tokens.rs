//! Nx tokens as `tasks-runner/tokens.ts` parses and renders them: `{name}` or
//! `{name.path}`, with `??` fallbacks such as `{options.port ?? env.PORT ?? 4200}`.
//! Only the scope `readyWhen` uses is ported: `env.` references are always tokens.

use std::borrow::Cow;
use std::collections::HashMap;

use serde_json::Value;

pub(super) enum Node {
    Text(String),
    Token(Token),
}

pub(super) struct Token {
    raw: String,
    parts: Vec<Part>,
}

enum Part {
    Reference { name: String, path: Option<String> },
    Literal(Vec<Node>),
}

pub(super) trait Scope {
    type Error;

    /// Whether `{name}` or `{name.path}` is a token. A fallback `env.` skips this check
    fn is_token(&self, name: &str, path: Option<&str>) -> bool;
    fn read(&self, name: &str, path: Option<&str>) -> Option<Cow<'_, Value>>;
    fn read_env(&self, name: &str) -> Result<Option<&str>, Self::Error>;
    fn no_value(&self, token: &str) -> Self::Error;
    /// Whether a value counts as unset, as missing, `null` and `""` always do
    fn is_unset(&self, value: &Value) -> bool;
    fn to_text(&self, value: &Value, token: &str) -> Result<String, Self::Error>;
}

/// Fails only on a fallback that follows a literal
pub(super) fn parse_tokens(template: &str, scope: &impl Scope) -> Result<Vec<Node>, String> {
    let mut nodes = Vec::new();
    let mut text = String::new();
    let mut index = 0;
    while let Some(offset) = template[index..].find('{') {
        let open = index + offset;
        let token = match find_closing_brace(template, open) {
            Some(close) => parse_token(&template[open..=close], scope)?.map(|t| (t, close)),
            None => None,
        };
        let Some((token, close)) = token else {
            // Not a token, but a token can still sit inside it: `{a,{projectRoot}}`
            text.push_str(&template[index..=open]);
            index = open + 1;
            continue;
        };
        text.push_str(&template[index..open]);
        if !text.is_empty() {
            nodes.push(Node::Text(std::mem::take(&mut text)));
        }
        nodes.push(Node::Token(token));
        index = close + 1;
    }
    text.push_str(&template[index..]);
    if !text.is_empty() {
        nodes.push(Node::Text(text));
    }
    Ok(nodes)
}

pub(super) fn render_tokens<S: Scope>(nodes: &[Node], scope: &S) -> Result<String, S::Error> {
    let mut rendered = String::new();
    for node in nodes {
        match node {
            Node::Text(text) => rendered.push_str(text),
            Node::Token(token) => rendered.push_str(&resolve_token(token, scope)?),
        }
    }
    Ok(rendered)
}

fn resolve_token<S: Scope>(token: &Token, scope: &S) -> Result<String, S::Error> {
    for part in &token.parts {
        let (name, path) = match part {
            Part::Literal(nodes) => return render_tokens(nodes, scope),
            Part::Reference { name, path } => (name.as_str(), path.as_deref()),
        };
        let value = match (name, path) {
            ("env", Some(path)) => scope
                .read_env(path)?
                .map(|value| Cow::Owned(Value::String(value.to_string()))),
            _ => scope.read(name, path),
        };
        if let Some(value) = value
            && !matches!(&*value, Value::Null)
            && value.as_str() != Some("")
            && !scope.is_unset(&value)
        {
            return scope.to_text(&value, &token.raw);
        }
    }
    Err(scope.no_value(&token.raw))
}

/// Walks a dotted path through own properties, as JS `Object.hasOwn` sees them
pub(super) fn read_path<'v>(value: &'v Value, path: Option<&str>) -> Option<Cow<'v, Value>> {
    let Some(path) = path else {
        return Some(Cow::Borrowed(value));
    };
    let mut value = Cow::Borrowed(value);
    for key in path.split('.') {
        value = own_property(value, key)?;
    }
    Some(value)
}

fn own_property<'v>(value: Cow<'v, Value>, key: &str) -> Option<Cow<'v, Value>> {
    match value {
        Cow::Borrowed(Value::Object(map)) => map.get(key).map(Cow::Borrowed),
        Cow::Borrowed(Value::Array(items)) if key == "length" => {
            Some(Cow::Owned(Value::from(items.len())))
        }
        Cow::Borrowed(Value::Array(items)) => {
            array_index(key).and_then(|i| items.get(i).map(Cow::Borrowed))
        }
        value => {
            // A JS string's length and indices count UTF-16 code units
            let units: Vec<u16> = value.as_str()?.encode_utf16().collect();
            if key == "length" {
                return Some(Cow::Owned(Value::from(units.len())));
            }
            let unit = *units.get(array_index(key)?)?;
            Some(Cow::Owned(Value::String(String::from_utf16_lossy(&[unit]))))
        }
    }
}

// `Object.hasOwn([a], "01")` is false: only the canonical spelling is an index
fn array_index(key: &str) -> Option<usize> {
    let canonical = key == "0"
        || (key.starts_with(|c: char| matches!(c, '1'..='9'))
            && key.bytes().all(|b| b.is_ascii_digit()));
    if canonical { key.parse().ok() } else { None }
}

// Windows env names are case-insensitive, but a copied env keeps the spelling
// Windows reported (`Path`, not `PATH`)
pub(super) fn read_env<'e>(
    env: &'e HashMap<String, String>,
    name: &str,
    case_insensitive: bool,
) -> Option<&'e str> {
    if let Some(value) = env.get(name) {
        return Some(value);
    }
    if !case_insensitive {
        return None;
    }
    let upper_name = name.to_uppercase();
    env.iter()
        .find(|(key, _)| key.to_uppercase() == upper_name)
        .map(|(_, value)| value.as_str())
}

fn parse_token(raw: &str, scope: &impl Scope) -> Result<Option<Token>, String> {
    let sources = split_fallbacks(&raw[1..raw.len() - 1]);
    if parse_reference(sources[0], scope, true).is_none() {
        return Ok(None);
    }
    let last = sources.len() - 1;
    let parts = sources
        .iter()
        .enumerate()
        .map(|(i, source)| {
            if let Some(reference) = parse_reference(source, scope, i == 0) {
                return Ok(reference);
            }
            if i < last {
                return Err(format!(
                    "\"{raw}\" has a fallback after the literal \"{source}\" that can never be used"
                ));
            }
            Ok(Part::Literal(parse_tokens(source, scope)?))
        })
        .collect::<Result<_, _>>()?;
    Ok(Some(Token {
        raw: raw.to_string(),
        parts,
    }))
}

fn parse_reference(source: &str, scope: &impl Scope, first: bool) -> Option<Part> {
    let (name, path) = match source.split_once('.') {
        Some((name, path)) => (name, Some(path)),
        None => (source, None),
    };
    let is_reference = if name == "env" {
        path.is_some_and(is_env_name) && (!first || scope.is_token(name, path))
    } else {
        scope.is_token(name, path)
    };
    is_reference.then(|| Part::Reference {
        name: name.to_string(),
        path: path.map(str::to_string),
    })
}

// The names an env file can define, plus parentheses for Windows names such as
// `ProgramFiles(x86)`. A glob such as `{env.ts,env.d.ts}` stays text
fn is_env_name(path: &str) -> bool {
    !path.is_empty()
        && path
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'(' | b')' | b'-'))
}

fn find_closing_brace(template: &str, open: usize) -> Option<usize> {
    let mut depth = 0usize;
    for (i, byte) in template.bytes().enumerate().skip(open) {
        match byte {
            b'{' => depth += 1,
            b'}' => {
                depth -= 1;
                if depth == 0 {
                    return Some(i);
                }
            }
            _ => {}
        }
    }
    None
}

fn split_fallbacks(expression: &str) -> Vec<&str> {
    let bytes = expression.as_bytes();
    let mut parts = Vec::new();
    let mut depth = 0i32;
    let mut start = 0;
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'{' => depth += 1,
            b'}' => depth -= 1,
            b'?' if depth == 0 && bytes.get(i + 1) == Some(&b'?') => {
                parts.push(&expression[start..i]);
                start = i + 2;
                i += 1;
            }
            _ => {}
        }
        i += 1;
    }
    parts.push(&expression[start..]);
    parts.into_iter().map(js_trim).collect()
}

// `String.prototype.trim`, which also strips U+FEFF but keeps U+0085
fn js_trim(text: &str) -> &str {
    text.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}')
}

/// `String(number)` in JS
pub(super) fn js_number(n: f64) -> String {
    if n == 0.0 {
        return "0".to_string();
    }
    if n.is_nan() {
        return "NaN".to_string();
    }
    if n.is_infinite() {
        return if n > 0.0 { "Infinity" } else { "-Infinity" }.to_string();
    }
    // Rust's `{:e}` gives the same shortest round-trip digits JS prints
    let scientific = format!("{:e}", n.abs());
    let (mantissa, exponent) = scientific.split_once('e').unwrap_or((&scientific, "0"));
    let digits = mantissa.replace('.', "");
    let k = digits.len() as i32;
    let n_exp = exponent.parse::<i32>().unwrap_or(0) + 1;
    let body = if k <= n_exp && n_exp <= 21 {
        format!("{digits}{}", "0".repeat((n_exp - k) as usize))
    } else if 0 < n_exp && n_exp <= 21 {
        format!(
            "{}.{}",
            &digits[..n_exp as usize],
            &digits[n_exp as usize..]
        )
    } else if -6 < n_exp && n_exp <= 0 {
        format!("0.{}{digits}", "0".repeat(-n_exp as usize))
    } else {
        let e = n_exp - 1;
        let sign = if e < 0 { '-' } else { '+' };
        let mantissa = if k == 1 {
            digits
        } else {
            format!("{}.{}", &digits[..1], &digits[1..])
        };
        format!("{mantissa}e{sign}{}", e.abs())
    };
    if n < 0.0 { format!("-{body}") } else { body }
}

/// `JSON.stringify` in JS. Object keys keep `serde_json`'s order
pub(super) fn js_json_stringify(value: &Value) -> String {
    let mut json = String::new();
    write_json(value, &mut json);
    json
}

fn write_json(value: &Value, json: &mut String) {
    match value {
        Value::Null => json.push_str("null"),
        Value::Bool(b) => json.push_str(if *b { "true" } else { "false" }),
        Value::Number(n) => match n.as_f64() {
            Some(n) if n.is_finite() => json.push_str(&js_number(n)),
            _ => json.push_str("null"),
        },
        // serde_json escapes a string exactly as JSON.stringify does
        Value::String(_) => json.push_str(&value.to_string()),
        Value::Array(items) => {
            json.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    json.push(',');
                }
                write_json(item, json);
            }
            json.push(']');
        }
        Value::Object(map) => {
            json.push('{');
            for (i, (key, item)) in map.iter().enumerate() {
                if i > 0 {
                    json.push(',');
                }
                json.push_str(&Value::String(key.clone()).to_string());
                json.push(':');
                write_json(item, json);
            }
            json.push('}');
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn prints_numbers_as_js_does() {
        for (n, text) in [
            (0.0, "0"),
            (-0.0, "0"),
            (4200.0, "4200"),
            (-1.5, "-1.5"),
            (0.1, "0.1"),
            (1e-6, "0.000001"),
            (1.5e-7, "1.5e-7"),
            (123456789012.0, "123456789012"),
            (1e20, "100000000000000000000"),
            (1e21, "1e+21"),
            (1.2345e25, "1.2345e+25"),
            (5e-324, "5e-324"),
            (f64::MAX, "1.7976931348623157e+308"),
        ] {
            assert_eq!(js_number(n), text, "{n:e}");
        }
    }

    #[test]
    fn stringifies_json_as_js_does() {
        assert_eq!(
            js_json_stringify(&json!({
                "a": [1, 2.5, 5e9, null, true],
                "b": { "c": "q\"\\\n\u{1}\u{2028}é" },
                "d": {}
            })),
            r#"{"a":[1,2.5,5000000000,null,true],"b":{"c":"q\"\\\n\u0001"#.to_string()
                + "\u{2028}é\"},\"d\":{}}"
        );
    }

    #[test]
    fn reads_own_properties_only() {
        let value = json!({ "a": { "b": [10, "xy"] }, "e": "" });
        let read = |path| read_path(&value, Some(path)).map(Cow::into_owned);
        assert_eq!(read("a.b.0"), Some(json!(10)));
        assert_eq!(read("a.b.length"), Some(json!(2)));
        assert_eq!(read("a.b.1.length"), Some(json!(2)));
        assert_eq!(read("a.b.1.1"), Some(json!("y")));
        assert_eq!(read("a.b.01"), None);
        assert_eq!(read("a.b.2"), None);
        assert_eq!(read("a.b.0.x"), None);
        assert_eq!(read("e"), Some(json!("")));
        assert_eq!(read("constructor"), None);
        assert_eq!(read(""), None);
        assert_eq!(
            read_path(&value, None).map(Cow::into_owned),
            Some(value.clone())
        );
    }

    #[test]
    fn reads_env_names_case_insensitively_on_request() {
        let env = HashMap::from([("Path".to_string(), "/bin".to_string())]);
        assert_eq!(read_env(&env, "Path", false), Some("/bin"));
        assert_eq!(read_env(&env, "PATH", false), None);
        assert_eq!(read_env(&env, "PATH", true), Some("/bin"));
        assert_eq!(read_env(&env, "HOME", true), None);
    }

    #[test]
    fn trims_fallbacks_as_js_does() {
        assert_eq!(
            split_fallbacks(" a ?? {b ?? c} ??\u{feff}d\u{a0}"),
            ["a", "{b ?? c}", "d"]
        );
        assert_eq!(js_trim("\u{85}x"), "\u{85}x");
    }
}
