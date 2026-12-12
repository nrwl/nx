use std::sync::LazyLock;

use regex_automata::meta::Regex;
use regex_automata::{Anchored, Input};

use crate::JsObject;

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
            .trim_matches(nx_js_value::is_js_whitespace);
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
