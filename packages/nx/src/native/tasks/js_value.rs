//! JS values as JSON carries them, with JS's object key order, its
//! `JSON.stringify` and its template-literal strings

use std::collections::HashMap;
use std::fmt;

use serde::de::{Deserialize, Deserializer, MapAccess, SeqAccess, Visitor};

/// An object's own string keys: array indices first, ascending, then the rest
/// in the order they were added
#[derive(Clone, PartialEq)]
pub struct JsObject<V> {
    entries: Vec<(String, V)>,
    index: HashMap<String, usize>,
}

// Keys only, as dotenv values are often secrets
impl<V> fmt::Debug for JsObject<V> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("JsObject")
            .field("keys", &self.keys())
            .finish()
    }
}

impl<V> Default for JsObject<V> {
    fn default() -> Self {
        Self {
            entries: vec![],
            index: HashMap::new(),
        }
    }
}

pub(crate) fn array_index(key: &str) -> Option<u32> {
    if key.is_empty()
        || (key.len() > 1 && key.starts_with('0'))
        || !key.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    key.parse::<u32>().ok().filter(|&i| i != u32::MAX)
}

impl<V> JsObject<V> {
    pub fn get(&self, key: &str) -> Option<&V> {
        self.index.get(key).map(|&i| &self.entries[i].1)
    }

    pub fn get_mut(&mut self, key: &str) -> Option<&mut V> {
        self.index.get(key).map(|&i| &mut self.entries[i].1)
    }

    pub fn contains(&self, key: &str) -> bool {
        self.index.contains_key(key)
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    pub fn set(&mut self, key: &str, value: V) {
        match self.index.get(key) {
            Some(&i) => self.entries[i].1 = value,
            None => {
                self.index.insert(key.to_string(), self.entries.len());
                self.entries.push((key.to_string(), value));
            }
        }
    }

    /// `delete`: the key goes to the end if it is set again
    pub fn remove(&mut self, key: &str) -> Option<V> {
        let i = self.index.remove(key)?;
        let (_, value) = self.entries.remove(i);
        for position in self.index.values_mut() {
            if *position > i {
                *position -= 1;
            }
        }
        Some(value)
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

    pub fn entries(&self) -> impl Iterator<Item = (String, &V)> + '_ {
        self.keys().into_iter().map(|k| {
            let v = &self.entries[self.index[&k]].1;
            (k, v)
        })
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum JsValue {
    Null,
    Bool(bool),
    Number(f64),
    String(String),
    Array(Vec<JsValue>),
    Object(JsObject<JsValue>),
}

impl JsValue {
    pub fn as_object(&self) -> Option<&JsObject<JsValue>> {
        match self {
            JsValue::Object(object) => Some(object),
            _ => None,
        }
    }

    pub fn as_array(&self) -> Option<&[JsValue]> {
        match self {
            JsValue::Array(items) => Some(items),
            _ => None,
        }
    }

    pub fn as_str(&self) -> Option<&str> {
        match self {
            JsValue::String(s) => Some(s),
            _ => None,
        }
    }

    /// `!!value`
    pub fn truthy(&self) -> bool {
        match self {
            JsValue::Null => false,
            JsValue::Bool(b) => *b,
            JsValue::Number(n) => *n != 0.0 && !n.is_nan(),
            JsValue::String(s) => !s.is_empty(),
            JsValue::Array(_) | JsValue::Object(_) => true,
        }
    }

    /// `typeof value`, with `null` apart
    pub fn type_of(&self) -> &'static str {
        match self {
            JsValue::Null | JsValue::Array(_) | JsValue::Object(_) => "object",
            JsValue::Bool(_) => "boolean",
            JsValue::Number(_) => "number",
            JsValue::String(_) => "string",
        }
    }

    /// `${value}`
    pub fn template(&self) -> String {
        match self {
            JsValue::Null => "null".into(),
            JsValue::Bool(b) => b.to_string(),
            JsValue::Number(n) => number_to_string(*n),
            JsValue::String(s) => s.clone(),
            JsValue::Array(items) => items
                .iter()
                .map(|item| match item {
                    JsValue::Null => String::new(),
                    item => item.template(),
                })
                .collect::<Vec<_>>()
                .join(","),
            JsValue::Object(_) => "[object Object]".into(),
        }
    }

    /// `JSON.stringify(value)`
    pub fn stringify(&self) -> String {
        let mut out = String::new();
        write_json(self, None, "", &mut out);
        out
    }

    /// `JSON.stringify(value, null, 2)`
    pub fn stringify_pretty(&self) -> String {
        let mut out = String::new();
        write_json(self, Some("  "), "", &mut out);
        out
    }
}

/// What a regex's `\s` and `String.prototype.trim` take
pub fn is_js_whitespace(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n' | '\u{b}' | '\u{c}' | '\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200a}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202f}'
                | '\u{205f}'
                | '\u{3000}'
                | '\u{feff}'
    )
}

/// `Number(s)`
pub fn string_to_number(s: &str) -> f64 {
    let s = s.trim_matches(is_js_whitespace);
    let radix_bits = match s.get(..2) {
        Some("0x" | "0X") => 4,
        Some("0o" | "0O") => 3,
        Some("0b" | "0B") => 1,
        _ => return decimal_to_number(s),
    };
    let mut bits = vec![];
    for c in s[2..].chars() {
        let Some(digit) = c.to_digit(1 << radix_bits) else {
            return f64::NAN;
        };
        bits.extend((0..radix_bits).rev().map(|i| (digit >> i) & 1 == 1));
    }
    if bits.is_empty() {
        return f64::NAN;
    }
    let bits = &bits[bits.iter().position(|&b| b).unwrap_or(bits.len())..];
    // The 53 leading bits, rounded half to even on the rest
    let kept = bits.len().min(53);
    let mut mantissa = bits[..kept].iter().fold(0u64, |m, &b| (m << 1) | b as u64);
    if let Some((&half, rest)) = bits[kept..].split_first()
        && half
        && (rest.contains(&true) || mantissa & 1 == 1)
    {
        mantissa += 1;
    }
    mantissa as f64 * 2f64.powi((bits.len() - kept) as i32)
}

fn decimal_to_number(s: &str) -> f64 {
    if s.is_empty() {
        return 0.0;
    }
    let unsigned = s.strip_prefix(['+', '-']).unwrap_or(s);
    if unsigned == "Infinity" {
        return if s.starts_with('-') {
            f64::NEG_INFINITY
        } else {
            f64::INFINITY
        };
    }
    let (mantissa, exponent) = unsigned
        .split_once(['e', 'E'])
        .map_or((unsigned, None), |(m, e)| (m, Some(e)));
    let (int, frac) = mantissa.split_once('.').unwrap_or((mantissa, ""));
    let digits = |d: &str| d.bytes().all(|b| b.is_ascii_digit());
    let exponent_ok = exponent.is_none_or(|e| {
        let e = e.strip_prefix(['+', '-']).unwrap_or(e);
        !e.is_empty() && digits(e)
    });
    if int.len() + frac.len() == 0 || !digits(int) || !digits(frac) || !exponent_ok {
        return f64::NAN;
    }
    // Rust rounds as JS does, and reads every form left here
    s.parse().unwrap_or(f64::NAN)
}

/// `Number.prototype.toString()`
pub fn number_to_string(n: f64) -> String {
    if n.is_nan() {
        return "NaN".into();
    }
    if n == 0.0 {
        return "0".into();
    }
    if n.is_infinite() {
        return if n > 0.0 { "Infinity" } else { "-Infinity" }.into();
    }
    if n < 0.0 {
        return format!("-{}", number_to_string(-n));
    }
    // Ryu picks the closest of the shortest digits that round-trip, as JS
    // does; `{:e}` picks any of them
    let mut buffer = ryu::Buffer::new();
    let printed = buffer.format_finite(n);
    let (mantissa, exponent) = printed.split_once('e').unwrap_or((printed, "0"));
    let (int, frac) = mantissa.split_once('.').unwrap_or((mantissa, ""));
    let all = format!("{int}{frac}");
    let digits = all.trim_start_matches('0');
    let mut point = int.len() as i32 - (all.len() - digits.len()) as i32;
    point += exponent.parse::<i32>().unwrap_or(0);
    let digits = digits.trim_end_matches('0');
    let k = digits.len() as i32;
    if k <= point && point <= 21 {
        format!("{digits}{}", "0".repeat((point - k) as usize))
    } else if 0 < point && point <= 21 {
        let (int, frac) = digits.split_at(point as usize);
        format!("{int}.{frac}")
    } else if -6 < point && point <= 0 {
        format!("0.{}{digits}", "0".repeat(-point as usize))
    } else {
        let sign = if point - 1 < 0 { '-' } else { '+' };
        let (first, rest) = digits.split_at(1);
        let rest = if rest.is_empty() {
            String::new()
        } else {
            format!(".{rest}")
        };
        format!("{first}{rest}e{sign}{}", (point - 1).abs())
    }
}

fn write_string(s: &str, out: &mut String) {
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{8}' => out.push_str("\\b"),
            '\u{c}' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
}

fn write_json(value: &JsValue, gap: Option<&str>, indent: &str, out: &mut String) {
    match value {
        JsValue::Null => out.push_str("null"),
        JsValue::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        JsValue::Number(n) if n.is_finite() => out.push_str(&number_to_string(*n)),
        JsValue::Number(_) => out.push_str("null"),
        JsValue::String(s) => write_string(s, out),
        JsValue::Array(items) if items.is_empty() => out.push_str("[]"),
        JsValue::Object(object) if object.is_empty() => out.push_str("{}"),
        JsValue::Array(items) => {
            let inner = format!("{indent}{}", gap.unwrap_or(""));
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                if gap.is_some() {
                    out.push('\n');
                    out.push_str(&inner);
                }
                write_json(item, gap, &inner, out);
            }
            if gap.is_some() {
                out.push('\n');
                out.push_str(indent);
            }
            out.push(']');
        }
        JsValue::Object(object) => {
            let inner = format!("{indent}{}", gap.unwrap_or(""));
            out.push('{');
            for (i, (key, item)) in object.entries().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                if gap.is_some() {
                    out.push('\n');
                    out.push_str(&inner);
                }
                write_string(&key, out);
                out.push(':');
                if gap.is_some() {
                    out.push(' ');
                }
                write_json(item, gap, &inner, out);
            }
            if gap.is_some() {
                out.push('\n');
                out.push_str(indent);
            }
            out.push('}');
        }
    }
}

impl<'de> Deserialize<'de> for JsValue {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct JsValueVisitor;

        impl<'de> Visitor<'de> for JsValueVisitor {
            type Value = JsValue;

            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
                f.write_str("JSON")
            }

            fn visit_unit<E>(self) -> Result<JsValue, E> {
                Ok(JsValue::Null)
            }

            fn visit_bool<E>(self, b: bool) -> Result<JsValue, E> {
                Ok(JsValue::Bool(b))
            }

            fn visit_i64<E>(self, n: i64) -> Result<JsValue, E> {
                Ok(JsValue::Number(n as f64))
            }

            fn visit_u64<E>(self, n: u64) -> Result<JsValue, E> {
                Ok(JsValue::Number(n as f64))
            }

            fn visit_f64<E>(self, n: f64) -> Result<JsValue, E> {
                Ok(JsValue::Number(n))
            }

            fn visit_str<E>(self, s: &str) -> Result<JsValue, E> {
                Ok(JsValue::String(s.to_string()))
            }

            fn visit_string<E>(self, s: String) -> Result<JsValue, E> {
                Ok(JsValue::String(s))
            }

            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<JsValue, A::Error> {
                let mut items = vec![];
                while let Some(item) = seq.next_element()? {
                    items.push(item);
                }
                Ok(JsValue::Array(items))
            }

            // `JSON.parse`: a repeated key keeps its first place and its last value
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<JsValue, A::Error> {
                let mut object = JsObject::default();
                while let Some((key, value)) = map.next_entry::<String, JsValue>()? {
                    object.set(&key, value);
                }
                Ok(JsValue::Object(object))
            }
        }

        deserializer.deserialize_any(JsValueVisitor)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(json: &str) -> JsValue {
        serde_json::from_str(json).unwrap()
    }

    #[test]
    fn keeps_the_key_order_js_gives_objects() {
        let value = parse(r#"{"b":1,"2":2,"a":3,"1":4,"01":5,"+1":7,"b":6}"#);
        assert_eq!(
            value.stringify(),
            r#"{"1":4,"2":2,"b":6,"a":3,"01":5,"+1":7}"#
        );
        let JsValue::Object(mut object) = value else {
            unreachable!()
        };
        object.remove("b");
        object.set("b", JsValue::Null);
        assert_eq!(object.keys(), ["1", "2", "a", "01", "+1", "b"]);
    }

    #[test]
    fn stringifies_as_json_stringify_does() {
        let value = parse(r#"{"a":[1,{"b":[]},{}],"c":"q\"\u0001\n","d":1.0,"e":null}"#);
        assert_eq!(
            value.stringify_pretty(),
            "{\n  \"a\": [\n    1,\n    {\n      \"b\": []\n    },\n    {}\n  ],\n  \"c\": \"q\\\"\\u0001\\n\",\n  \"d\": 1,\n  \"e\": null\n}"
        );
    }

    #[test]
    fn prints_numbers_as_js_does() {
        for (n, js) in [
            (1.0, "1"),
            (-1.5, "-1.5"),
            (0.1, "0.1"),
            (123456789.0, "123456789"),
            (1e21, "1e+21"),
            (1.5e21, "1.5e+21"),
            (1e20, "100000000000000000000"),
            (1e-6, "0.000001"),
            (1e-7, "1e-7"),
            (1.25e-7, "1.25e-7"),
            (1.0 / 3.0, "0.3333333333333333"),
        ] {
            assert_eq!(number_to_string(n), js, "{n}");
        }
        // Parsed from JSON, then printed: shortest digits, closest of those
        for js in [
            "9.290599270658301",
            "824975079681881.2",
            "5e-324",
            "1.7976931348623157e+308",
        ] {
            assert_eq!(parse(js).stringify(), js);
        }
    }

    #[test]
    fn reads_strings_as_number_does() {
        for (s, js) in [
            ("", "0"),
            (" ", "0"),
            ("\t\n", "0"),
            ("0", "0"),
            ("-0", "0"),
            ("+1", "1"),
            ("1.", "1"),
            (".5", "0.5"),
            ("+.5e-3", "0.0005"),
            ("5.e2", "500"),
            (".", "NaN"),
            ("-", "NaN"),
            ("+", "NaN"),
            ("e5", "NaN"),
            ("1e", "NaN"),
            ("1e+", "NaN"),
            ("1E+5", "100000"),
            ("1e-7", "1e-7"),
            (" 7 ", "7"),
            ("\u{a0}7\u{2028}", "7"),
            ("\u{feff}3", "3"),
            ("0x1A", "26"),
            ("0X1a", "26"),
            ("-0x10", "NaN"),
            ("0x", "NaN"),
            ("0b101", "5"),
            ("0B2", "NaN"),
            ("0o17", "15"),
            ("0o8", "NaN"),
            ("0x1g", "NaN"),
            ("Infinity", "Infinity"),
            ("+Infinity", "Infinity"),
            ("-Infinity", "-Infinity"),
            ("infinity", "NaN"),
            ("inf", "NaN"),
            ("nan", "NaN"),
            ("NaN", "NaN"),
            ("1_000", "NaN"),
            ("1,5", "NaN"),
            ("\u{661}", "NaN"),
            ("00012", "12"),
            ("0012.50", "12.5"),
            ("1e400", "Infinity"),
            ("-1e400", "-Infinity"),
            ("1e-400", "0"),
            ("9007199254740993", "9007199254740992"),
            ("0x20000000000001", "9007199254740992"),
            ("0x20000000000003", "9007199254740996"),
            ("0x1fffffffffffff8", "144115188075855870"),
            ("0xfffffffffffff800", "18446744073709550000"),
            (
                "0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF",
                "3.5681192317649e+44",
            ),
            ("0.1e1", "1"),
            ("12abc", "NaN"),
            ("1 2", "NaN"),
        ] {
            assert_eq!(number_to_string(string_to_number(s)), js, "{s:?}");
        }
    }

    #[test]
    fn templates_as_js_does() {
        let value = parse(r#"[1,"a",null,[true,[2]],{}]"#);
        assert_eq!(value.template(), "1,a,,true,2,[object Object]");
    }
}

/// Names JS objects inherit, which its lookups find even when unset
pub(crate) const OBJECT_PROTOTYPE: [&str; 12] = [
    "constructor",
    "__defineGetter__",
    "__defineSetter__",
    "hasOwnProperty",
    "__lookupGetter__",
    "__lookupSetter__",
    "isPrototypeOf",
    "propertyIsEnumerable",
    "toString",
    "valueOf",
    "__proto__",
    "toLocaleString",
];

pub(crate) fn field<'a>(value: &'a JsValue, key: &str) -> Option<&'a JsValue> {
    value.as_object()?.get(key)
}

pub(crate) fn is(value: Option<&JsValue>, s: &str) -> bool {
    value.and_then(JsValue::as_str) == Some(s)
}

/// `a === b`
pub(crate) fn strict_equals(a: &JsValue, b: &JsValue) -> bool {
    match (a, b) {
        (JsValue::Null, JsValue::Null) => true,
        (JsValue::Bool(a), JsValue::Bool(b)) => a == b,
        (JsValue::Number(a), JsValue::Number(b)) => a == b,
        (JsValue::String(a), JsValue::String(b)) => a == b,
        _ => false,
    }
}

/// `Array.prototype.includes`
pub(crate) fn includes(items: &[JsValue], value: &JsValue) -> bool {
    items.iter().any(|item| match (item, value) {
        (JsValue::Number(a), JsValue::Number(b)) if a.is_nan() && b.is_nan() => true,
        (item, value) => strict_equals(item, value),
    })
}

pub(crate) fn assign(target: &mut JsObject<JsValue>, source: &JsObject<JsValue>) {
    for (key, value) in source.entries() {
        target.set(&key, value.clone());
    }
}
