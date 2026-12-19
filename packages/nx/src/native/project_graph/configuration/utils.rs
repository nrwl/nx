//! project-graph/utils/project-configuration/utils.ts.

use std::borrow::Cow;
use std::collections::HashMap;
use std::fmt;

use indexmap::IndexSet;

use super::source_maps::{
    SourceInformation, SourceMap, TARGET_DEFAULTS_PLUGIN_NAME, read_array_item_source_info,
    read_object_property_source_info,
};
pub use super::value::is_object;
use super::value::{Object, Value, is_integer_like, js_insert, same_value};

pub const NX_SPREAD_TOKEN: &str = "...";

/// The union of `Object.keys` across every truthy value, in first-seen order.
pub fn unique_keys_in_objects(objs: &[Option<&Value>]) -> IndexSet<String> {
    let mut keys = IndexSet::new();
    for obj in objs.iter().flatten() {
        if is_truthy(obj) {
            keys.extend(own_keys(obj));
        }
    }
    keys
}

/// `INTEGER_LIKE_KEY_PATTERN.test(key)`, `/^(0|[1-9]\d*)$/`. Unlike
/// `value::is_integer_like`, it has no upper bound.
pub fn matches_integer_like_key_pattern(key: &str) -> bool {
    key == "0"
        || (key.starts_with(|c: char| ('1'..='9').contains(&c))
            && key.bytes().all(|b| b.is_ascii_digit()))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IntegerLikeSpreadKeyError {
    pub key: String,
    pub context: String,
}

impl fmt::Display for IntegerLikeSpreadKeyError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let key = serde_json::to_string(&self.key).map_err(|_| fmt::Error)?;
        write!(
            f,
            "{} uses an integer-like key ({key}) alongside the '...' spread token. Integer-like keys are enumerated before other keys regardless of authored order, so their position relative to '...' is ambiguous. Rename the key (e.g. add a non-numeric prefix) or restructure the object.",
            self.context
        )
    }
}

impl std::error::Error for IntegerLikeSpreadKeyError {}

impl IntegerLikeSpreadKeyError {
    pub fn new(key: &str, context: &str) -> Self {
        Self {
            key: key.to_string(),
            context: context.to_string(),
        }
    }
}

/// Rejects a `'...'` spread object whose first enumerated key is integer-like.
/// Merge layers that let the base win a key must call it too, so the error
/// does not depend on which side owns the key.
pub fn assert_no_integer_like_spread_key(
    value: Option<&Value>,
    error_context: &str,
) -> Result<(), IntegerLikeSpreadKeyError> {
    match value {
        Some(Value::Object(object)) => assert_no_integer_like_key_in_spread(object, error_context),
        _ => Ok(()),
    }
}

fn assert_no_integer_like_key_in_spread(
    object: &Object,
    error_context: &str,
) -> Result<(), IntegerLikeSpreadKeyError> {
    if !is_spread_object(object) {
        return Ok(());
    }
    match first_js_key(object.keys().map(String::as_str)) {
        Some(first) if matches_integer_like_key_pattern(first) => {
            Err(IntegerLikeSpreadKeyError::new(first, error_context))
        }
        _ => Ok(()),
    }
}

/// The first key `Object.keys` returns: array-index keys come first, in
/// ascending order.
pub fn first_js_key<'a>(keys: impl IntoIterator<Item = &'a str>) -> Option<&'a str> {
    let mut first = None;
    let mut smallest_index: Option<(u64, &str)> = None;
    for key in keys {
        first.get_or_insert(key);
        if is_integer_like(key) {
            let index: u64 = key.parse().expect("integer-like keys parse");
            if smallest_index.is_none_or(|(smallest, _)| index < smallest) {
                smallest_index = Some((index, key));
            }
        }
    }
    smallest_index.map(|(_, key)| key).or(first)
}

pub struct SourceMapContext<'a> {
    pub source_map: &'a mut SourceMap,
    pub key: &'a str,
    pub source_information: &'a SourceInformation,
}

/// `"..."` in `new_value` (as an array element or a key set to `true`)
/// expands the base at that position; otherwise `new_value` replaces
/// `base_value`. With `defer_spreads_without_base`, an unresolvable spread is
/// kept so a later merge layer can expand it.
pub fn get_merge_value_result(
    base_value: Option<&Value>,
    new_value: Option<&Value>,
    mut source_map_context: Option<SourceMapContext<'_>>,
    defer_spreads_without_base: bool,
) -> Result<Option<Value>, IntegerLikeSpreadKeyError> {
    if new_value.is_none() && base_value.is_some() {
        return Ok(base_value.cloned());
    }

    match new_value {
        Some(Value::Array(items)) => {
            let base_items = base_value.map(|base| match base {
                Value::Array(base_items) => base_items.as_slice(),
                _ => &[],
            });
            return Ok(Some(Value::Array(merge_array_value(
                base_items,
                items,
                source_map_context,
                defer_spreads_without_base,
            ))));
        }
        Some(Value::Object(object)) if is_spread_object(object) => {
            return Ok(Some(Value::Object(merge_object_with_spread(
                base_value,
                object,
                source_map_context.as_mut(),
                defer_spreads_without_base,
            )?)));
        }
        _ => {}
    }

    record_replaced_primitive(
        source_map_context,
        is_unchanged_primitive(new_value, base_value),
    );
    Ok(new_value.cloned())
}

/// Attributes a replaced primitive to the new layer. A no-op replace keeps the
/// attribution of the layer that introduced the value, unless that
/// attribution is a target-defaults stamp.
pub fn record_replaced_primitive(mut ctx: Option<SourceMapContext<'_>>, unchanged: bool) {
    if !unchanged || is_reclaimable_target_defaults_stamp(ctx.as_ref()) {
        write_top_level_source_map(ctx.as_mut());
    }
}

fn is_spread_object(object: &Object) -> bool {
    object.get(NX_SPREAD_TOKEN) == Some(&Value::Bool(true))
}

/// An array element that stands for `"..."`.
pub trait SpreadToken: Clone {
    fn is_spread_token(&self) -> bool;
}

impl SpreadToken for Value {
    fn is_spread_token(&self) -> bool {
        matches!(self, Value::String(s) if s == NX_SPREAD_TOKEN)
    }
}

impl SpreadToken for String {
    fn is_spread_token(&self) -> bool {
        self == NX_SPREAD_TOKEN
    }
}

fn is_reclaimable_target_defaults_stamp(ctx: Option<&SourceMapContext<'_>>) -> bool {
    ctx.is_some_and(|ctx| {
        ctx.source_map
            .get(ctx.key)
            .is_some_and(|existing| existing.1 == TARGET_DEFAULTS_PLUGIN_NAME)
            && ctx.source_information.1 != TARGET_DEFAULTS_PLUGIN_NAME
    })
}

fn is_unchanged_primitive(new_value: Option<&Value>, base_value: Option<&Value>) -> bool {
    match (new_value, base_value) {
        (Some(new_value), Some(base_value)) => {
            !matches!(new_value, Value::Object(_) | Value::Array(_))
                && same_value(new_value, base_value)
        }
        _ => false,
    }
}

/// The array half of `getMergeValueResult`. `base_value` is `Some(&[])` for a
/// base that is present but not an array.
pub fn merge_array_value<T: SpreadToken>(
    base_value: Option<&[T]>,
    new_value: &[T],
    mut ctx: Option<SourceMapContext<'_>>,
    defer_spreads_without_base: bool,
) -> Vec<T> {
    if !new_value.iter().any(SpreadToken::is_spread_token) {
        if let Some(ctx) = ctx.as_mut() {
            for i in 0..new_value.len() {
                ctx.source_map
                    .insert(format!("{}.{i}", ctx.key), ctx.source_information.clone());
            }
        }
        write_top_level_source_map(ctx.as_mut());
        return new_value.to_vec();
    }

    let base_array = base_value.unwrap_or_default();
    // Snapshot before writing: expanding the spread reads `{key}.{i}` entries
    // that a prefix authored before `'...'` has already overwritten.
    let base_per_index_sources: Vec<Option<SourceInformation>> = match ctx.as_ref() {
        Some(ctx) => (0..base_array.len())
            .map(|i| read_array_item_source_info(ctx.source_map, ctx.key, i).cloned())
            .collect(),
        None => Vec::new(),
    };

    let mut result = Vec::new();
    let record_at =
        |ctx: &mut Option<SourceMapContext<'_>>, index: usize, info: Option<SourceInformation>| {
            if let (Some(ctx), Some(info)) = (ctx.as_mut(), info) {
                ctx.source_map.insert(format!("{}.{index}", ctx.key), info);
            }
        };

    for element in new_value {
        if element.is_spread_token() {
            if defer_spreads_without_base && base_value.is_none() {
                let info = ctx.as_ref().map(|ctx| ctx.source_information.clone());
                record_at(&mut ctx, result.len(), info);
                result.push(element.clone());
            } else {
                for (base_index, base_element) in base_array.iter().enumerate() {
                    record_at(
                        &mut ctx,
                        result.len(),
                        base_per_index_sources.get(base_index).cloned().flatten(),
                    );
                    result.push(base_element.clone());
                }
            }
            continue;
        }

        let info = ctx.as_ref().map(|ctx| ctx.source_information.clone());
        record_at(&mut ctx, result.len(), info);
        result.push(element.clone());
    }

    write_top_level_source_map(ctx.as_mut());
    result
}

fn merge_object_with_spread(
    base_value: Option<&Value>,
    new_value: &Object,
    mut ctx: Option<&mut SourceMapContext<'_>>,
    defer_spreads_without_base: bool,
) -> Result<Object, IntegerLikeSpreadKeyError> {
    let empty = Object::new();
    let base_obj = match base_value {
        Some(Value::Object(object)) => object,
        _ => &empty,
    };
    let error_context = match ctx.as_deref() {
        Some(ctx) if !ctx.key.is_empty() => format!("Object at \"{}\"", ctx.key),
        _ => "Object".to_string(),
    };
    assert_no_integer_like_key_in_spread(new_value, &error_context)?;

    let mut result = Object::new();
    // Base sources of shared keys written before `'...'`, which the spread
    // restores after the new layer has overwritten them.
    let mut captured_base_sources: HashMap<String, Option<SourceInformation>> = HashMap::new();

    for (new_key, new_entry) in new_value {
        if new_key == NX_SPREAD_TOKEN {
            if defer_spreads_without_base && base_value.is_none() {
                js_insert(&mut result, NX_SPREAD_TOKEN.to_string(), Value::Bool(true));
                continue;
            }
            for (base_key, base_entry) in base_obj {
                js_insert(&mut result, base_key.clone(), base_entry.clone());
                if let Some(ctx) = ctx.as_deref_mut() {
                    let base_source = match captured_base_sources.get(base_key) {
                        Some(captured) => captured.clone(),
                        None => read_object_property_source_info(ctx.source_map, ctx.key, base_key)
                            .cloned(),
                    };
                    if let Some(base_source) = base_source {
                        ctx.source_map
                            .insert(format!("{}.{base_key}", ctx.key), base_source);
                    }
                }
            }
            continue;
        }

        if let Some(ctx) = ctx.as_deref_mut()
            && base_obj.contains_key(new_key)
            && !captured_base_sources.contains_key(new_key)
        {
            captured_base_sources.insert(
                new_key.clone(),
                read_object_property_source_info(ctx.source_map, ctx.key, new_key).cloned(),
            );
        }

        js_insert(&mut result, new_key.clone(), new_entry.clone());
        if let Some(ctx) = ctx.as_deref_mut() {
            ctx.source_map.insert(
                format!("{}.{new_key}", ctx.key),
                ctx.source_information.clone(),
            );
        }
    }

    write_top_level_source_map(ctx);
    Ok(result)
}

pub fn write_top_level_source_map(ctx: Option<&mut SourceMapContext<'_>>) {
    if let Some(ctx) = ctx {
        ctx.source_map
            .insert(ctx.key.to_string(), ctx.source_information.clone());
    }
}

/// JS truthiness.
pub fn is_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => *n != 0.0 && !n.is_nan(),
        Value::BigInt { words, .. } => words.iter().any(|w| *w != 0),
        Value::String(s) => !s.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

/// `Object.keys(value)` for a value that is not null: an array's and a
/// string's indexes, an object's own keys, and nothing for other primitives.
pub fn own_keys(value: &Value) -> Vec<String> {
    match value {
        Value::Object(object) => object.keys().cloned().collect(),
        Value::Array(items) => (0..items.len()).map(|i| i.to_string()).collect(),
        Value::String(s) => (0..s.encode_utf16().count())
            .map(|i| i.to_string())
            .collect(),
        _ => Vec::new(),
    }
}

/// `value[key]` for an own key or index; inherited properties read as absent.
pub fn get_property<'a>(value: &'a Value, key: &str) -> Option<Cow<'a, Value>> {
    match value {
        Value::Object(object) => object.get(key).map(Cow::Borrowed),
        Value::Array(items) => array_index(key)
            .and_then(|i| items.get(i))
            .map(Cow::Borrowed),
        Value::String(s) => array_index(key)
            .and_then(|i| s.encode_utf16().nth(i))
            .map(|unit| Cow::Owned(Value::String(String::from_utf16_lossy(&[unit])))),
        _ => None,
    }
}

fn array_index(key: &str) -> Option<usize> {
    if matches_integer_like_key_pattern(key) {
        key.parse().ok()
    } else {
        None
    }
}

/// JS `String(value)` for a primitive; `None` stands for `undefined`.
pub fn js_to_string(value: Option<&Value>) -> String {
    match value {
        None => "undefined".to_string(),
        Some(Value::Null) => "null".to_string(),
        Some(Value::Bool(b)) => b.to_string(),
        Some(Value::Number(n)) => js_number_to_string(*n),
        Some(Value::BigInt { negative, words }) => bigint_to_string(*negative, words),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(items)) => items
            .iter()
            .map(|item| match item {
                Value::Null => String::new(),
                item => js_to_string(Some(item)),
            })
            .collect::<Vec<_>>()
            .join(","),
        Some(Value::Object(_)) => "[object Object]".to_string(),
    }
}

/// `Number.prototype.toString()`.
pub fn js_number_to_string(n: f64) -> String {
    if n.is_nan() {
        return "NaN".to_string();
    }
    if n.is_infinite() {
        return if n > 0.0 { "Infinity" } else { "-Infinity" }.to_string();
    }
    if n == 0.0 {
        return "0".to_string();
    }
    let sign = if n < 0.0 { "-" } else { "" };
    // `{:e}` is the shortest round-trip form, `d.ddde<exp>`.
    let exp_form = format!("{:e}", n.abs());
    let (mantissa, exponent) = exp_form.split_once('e').expect("`{:e}` has an exponent");
    let digits: String = mantissa.chars().filter(|c| *c != '.').collect();
    let k = digits.len() as i32;
    let point = exponent
        .parse::<i32>()
        .expect("`{:e}` exponent is an integer")
        + 1;

    let body = if k <= point && point <= 21 {
        format!("{digits}{}", "0".repeat((point - k) as usize))
    } else if 0 < point && point <= 21 {
        format!(
            "{}.{}",
            &digits[..point as usize],
            &digits[point as usize..]
        )
    } else if -6 < point && point <= 0 {
        format!("0.{}{digits}", "0".repeat((-point) as usize))
    } else {
        let exp = point - 1;
        let exp_sign = if exp < 0 { '-' } else { '+' };
        let (first, rest) = digits.split_at(1);
        if rest.is_empty() {
            format!("{first}e{exp_sign}{}", exp.abs())
        } else {
            format!("{first}.{rest}e{exp_sign}{}", exp.abs())
        }
    };
    format!("{sign}{body}")
}

fn bigint_to_string(negative: bool, words: &[u64]) -> String {
    let mut words: Vec<u64> = words.to_vec();
    let mut digits = Vec::new();
    while words.iter().any(|w| *w != 0) {
        let mut remainder: u128 = 0;
        for word in words.iter_mut().rev() {
            let current = (remainder << 64) | *word as u128;
            *word = (current / 10) as u64;
            remainder = current % 10;
        }
        digits.push(b'0' + remainder as u8);
    }
    if digits.is_empty() {
        return "0".to_string();
    }
    if negative {
        digits.push(b'-');
    }
    digits.reverse();
    String::from_utf8(digits).expect("decimal digits are ASCII")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn v(json: &str) -> Value {
        serde_json::from_str(json).unwrap()
    }

    fn info(file: &str, plugin: &str) -> SourceInformation {
        (Some(file.to_string()), plugin.to_string())
    }

    fn merge(base: Option<Value>, new: Option<Value>) -> Option<Value> {
        get_merge_value_result(base.as_ref(), new.as_ref(), None, false).unwrap()
    }

    fn merge_with(
        base: Option<Value>,
        new: Value,
        source_map: &mut SourceMap,
        key: &str,
        source: &SourceInformation,
    ) -> Value {
        get_merge_value_result(
            base.as_ref(),
            Some(&new),
            Some(SourceMapContext {
                source_map,
                key,
                source_information: source,
            }),
            false,
        )
        .unwrap()
        .unwrap()
    }

    #[test]
    fn merges_array_with_spread_at_beginning_end_and_middle() {
        let base = Some(v(r#"["x","y"]"#));
        assert_eq!(
            merge(base.clone(), Some(v(r#"["...","a","b"]"#))),
            Some(v(r#"["x","y","a","b"]"#))
        );
        assert_eq!(
            merge(base.clone(), Some(v(r#"["a","b","..."]"#))),
            Some(v(r#"["a","b","x","y"]"#))
        );
        assert_eq!(
            merge(base, Some(v(r#"["a","...","b"]"#))),
            Some(v(r#"["a","x","y","b"]"#))
        );
    }

    #[test]
    fn replaces_array_without_spread() {
        assert_eq!(
            merge(Some(v(r#"["x","y"]"#)), Some(v(r#"["a","b"]"#))),
            Some(v(r#"["a","b"]"#))
        );
    }

    #[test]
    fn includes_a_literal_spread_from_the_base() {
        assert_eq!(
            merge(Some(v(r#"["a","..."]"#)), Some(v(r#"["...","b"]"#))),
            Some(v(r#"["a","...","b"]"#))
        );
    }

    #[test]
    fn handles_multiple_levels_of_spread_nesting() {
        let after_package_json = merge(Some(v(r#"["td1","..."]"#)), Some(v(r#"["...","pkg1"]"#)));
        assert_eq!(after_package_json, Some(v(r#"["td1","...","pkg1"]"#)));
        let last = merge(after_package_json, Some(v(r#"["...","proj1"]"#)));
        assert_eq!(last, Some(v(r#"["td1","...","pkg1","proj1"]"#)));
    }

    #[test]
    fn handles_spread_at_different_positions_across_layers() {
        let after_layer1 = merge(Some(v(r#"["x"]"#)), Some(v(r#"["...","a"]"#)));
        assert_eq!(after_layer1, Some(v(r#"["x","a"]"#)));
        let last = merge(after_layer1, Some(v(r#"["b","...","c"]"#)));
        assert_eq!(last, Some(v(r#"["b","x","a","c"]"#)));
    }

    #[test]
    fn handles_spread_in_all_three_layers() {
        let after_td = merge(Some(v(r#"["original"]"#)), Some(v(r#"["...","td"]"#)));
        assert_eq!(after_td, Some(v(r#"["original","td"]"#)));
        let after_pkg = merge(after_td, Some(v(r#"["pkg","..."]"#)));
        assert_eq!(after_pkg, Some(v(r#"["pkg","original","td"]"#)));
        let last = merge(after_pkg, Some(v(r#"["...","proj"]"#)));
        assert_eq!(last, Some(v(r#"["pkg","original","td","proj"]"#)));
    }

    #[test]
    fn handles_empty_base_and_spread_only() {
        assert_eq!(merge(None, Some(v(r#"["...","a"]"#))), Some(v(r#"["a"]"#)));
        assert_eq!(
            merge(Some(v(r#"["x"]"#)), Some(v(r#"["..."]"#))),
            Some(v(r#"["x"]"#))
        );
    }

    #[test]
    fn merges_objects_with_spread() {
        assert_eq!(
            merge(
                Some(v(r#"{"a":1,"b":2}"#)),
                Some(v(r#"{"...":true,"c":3}"#))
            ),
            Some(v(r#"{"a":1,"b":2,"c":3}"#))
        );
        assert_eq!(
            merge(
                Some(v(r#"{"a":1,"b":2}"#)),
                Some(v(r#"{"...":true,"b":99,"c":3}"#))
            ),
            Some(v(r#"{"a":1,"b":99,"c":3}"#))
        );
        let after_layer1 = merge(Some(v(r#"{"a":1}"#)), Some(v(r#"{"...":true,"b":2}"#)));
        assert_eq!(after_layer1, Some(v(r#"{"a":1,"b":2}"#)));
        assert_eq!(
            merge(after_layer1, Some(v(r#"{"...":true,"c":3}"#))),
            Some(v(r#"{"a":1,"b":2,"c":3}"#))
        );
        assert_eq!(
            merge(Some(v(r#"{"a":1,"b":2}"#)), Some(v(r#"{"c":3}"#))),
            Some(v(r#"{"c":3}"#))
        );
    }

    #[test]
    fn tracks_sources_for_array_spread_elements() {
        let mut map = SourceMap::new();
        map.insert("inputs".into(), info("base.json", "base-plugin"));
        let result = merge_with(
            Some(v(r#"["a","b"]"#)),
            v(r#"["...","c"]"#),
            &mut map,
            "inputs",
            &info("new.json", "new-plugin"),
        );
        assert_eq!(result, v(r#"["a","b","c"]"#));
        assert_eq!(map["inputs"], info("new.json", "new-plugin"));
        assert_eq!(map["inputs.0"], info("base.json", "base-plugin"));
        assert_eq!(map["inputs.1"], info("base.json", "base-plugin"));
        assert_eq!(map["inputs.2"], info("new.json", "new-plugin"));
    }

    #[test]
    fn tracks_sources_through_nested_spread_merges() {
        let mut map = SourceMap::new();
        map.insert("inputs".into(), info("original", "plugin"));
        let after_layer1 = merge_with(
            Some(v(r#"["a"]"#)),
            v(r#"["...","b"]"#),
            &mut map,
            "inputs",
            &info("target-defaults", "nx/target-defaults"),
        );
        assert_eq!(after_layer1, v(r#"["a","b"]"#));
        assert_eq!(map["inputs.0"], info("original", "plugin"));
        assert_eq!(
            map["inputs.1"],
            info("target-defaults", "nx/target-defaults")
        );

        let after_layer2 = merge_with(
            Some(after_layer1),
            v(r#"["c","..."]"#),
            &mut map,
            "inputs",
            &info("package.json", "nx/package-json"),
        );
        assert_eq!(after_layer2, v(r#"["c","a","b"]"#));
        assert_eq!(map["inputs.0"], info("package.json", "nx/package-json"));
        assert_eq!(map["inputs.1"], info("original", "plugin"));
        assert_eq!(
            map["inputs.2"],
            info("target-defaults", "nx/target-defaults")
        );
    }

    #[test]
    fn keeps_per_index_sources_across_chained_array_spreads() {
        let mut map = SourceMap::new();
        let (a, b, c) = (
            info("a.json", "plugin-a"),
            info("b.json", "plugin-b"),
            info("c.json", "plugin-c"),
        );

        let after_a = merge_with(None, v("[1,2,3]"), &mut map, "arr", &a);
        assert_eq!(after_a, v("[1,2,3]"));
        for i in 0..3 {
            assert_eq!(map[&format!("arr.{i}")], a);
        }

        let after_b = merge_with(Some(after_a), v(r#"["...",4]"#), &mut map, "arr", &b);
        assert_eq!(after_b, v("[1,2,3,4]"));
        for i in 0..3 {
            assert_eq!(map[&format!("arr.{i}")], a);
        }
        assert_eq!(map["arr.3"], b);

        let after_c = merge_with(Some(after_b), v(r#"[0,"..."]"#), &mut map, "arr", &c);
        assert_eq!(after_c, v("[0,1,2,3,4]"));
        assert_eq!(map["arr.0"], c);
        assert_eq!(map["arr.1"], a);
        assert_eq!(map["arr.2"], a);
        assert_eq!(map["arr.3"], a);
        assert_eq!(map["arr.4"], b);
        assert_eq!(map["arr"], c);
    }

    #[test]
    fn falls_back_to_the_parent_key_source_for_base_items() {
        let mut map = SourceMap::new();
        map.insert("arr".into(), info("legacy.json", "legacy-plugin"));
        let result = merge_with(
            Some(v(r#"["x","y"]"#)),
            v(r#"["...","z"]"#),
            &mut map,
            "arr",
            &info("new.json", "new-plugin"),
        );
        assert_eq!(result, v(r#"["x","y","z"]"#));
        assert_eq!(map["arr.0"], info("legacy.json", "legacy-plugin"));
        assert_eq!(map["arr.1"], info("legacy.json", "legacy-plugin"));
        assert_eq!(map["arr.2"], info("new.json", "new-plugin"));
    }

    #[test]
    fn tracks_sources_for_object_spreads() {
        let mut map = SourceMap::new();
        map.insert("options".into(), info("base.json", "base-plugin"));
        let result = merge_with(
            Some(v(r#"{"a":1,"b":2}"#)),
            v(r#"{"...":true,"c":3}"#),
            &mut map,
            "options",
            &info("new.json", "new-plugin"),
        );
        assert_eq!(result, v(r#"{"a":1,"b":2,"c":3}"#));
        assert_eq!(map["options"], info("new.json", "new-plugin"));
        assert_eq!(map["options.a"], info("base.json", "base-plugin"));
        assert_eq!(map["options.b"], info("base.json", "base-plugin"));
        assert_eq!(map["options.c"], info("new.json", "new-plugin"));
    }

    #[test]
    fn handles_edge_cases() {
        assert_eq!(
            merge(None, Some(v(r#"["a","b"]"#))),
            Some(v(r#"["a","b"]"#))
        );
        assert_eq!(
            merge(Some(v(r#"["a","b"]"#)), None),
            Some(v(r#"["a","b"]"#))
        );
        assert_eq!(
            merge(Some(v(r#"["a"]"#)), Some(Value::Null)),
            Some(Value::Null)
        );
        assert_eq!(
            merge(Some(v(r#""old""#)), Some(v(r#""new""#))),
            Some(v(r#""new""#))
        );
        assert_eq!(
            merge(Some(v(r#"{"a":1}"#)), Some(v(r#"["a","b"]"#))),
            Some(v(r#"["a","b"]"#))
        );
        assert_eq!(
            merge(Some(v(r#"["a","b"]"#)), Some(v(r#"{"a":1}"#))),
            Some(v(r#"{"a":1}"#))
        );
        assert_eq!(
            merge(Some(v(r#"["x","y"]"#)), Some(v(r#"["...","a","...","b"]"#))),
            Some(v(r#"["x","y","a","x","y","b"]"#))
        );
    }

    #[test]
    fn keeps_base_attribution_for_a_shared_key_before_the_spread() {
        let mut map = SourceMap::new();
        map.insert("obj".into(), info("a.json", "plugin-a"));
        map.insert("obj.z".into(), info("a.json", "plugin-a"));
        let result = merge_with(
            Some(v(r#"{"z":1}"#)),
            v(r#"{"z":99,"...":true}"#),
            &mut map,
            "obj",
            &info("b.json", "plugin-b"),
        );
        assert_eq!(result, v(r#"{"z":1}"#));
        assert_eq!(map["obj.z"], info("a.json", "plugin-a"));
    }

    #[test]
    fn keeps_base_attribution_across_three_spread_layers() {
        let mut map = SourceMap::new();
        let (a, b, c) = (
            info("a.json", "plugin-a"),
            info("b.json", "plugin-b"),
            info("c.json", "plugin-c"),
        );
        merge_with(None, v(r#"{"x":1}"#), &mut map, "obj", &a);
        merge_with(
            Some(v(r#"{"x":1}"#)),
            v(r#"{"x":99,"...":true}"#),
            &mut map,
            "obj",
            &b,
        );
        assert_eq!(map["obj.x"], a);
        let last = merge_with(
            Some(v(r#"{"x":1}"#)),
            v(r#"{"...":true,"y":2}"#),
            &mut map,
            "obj",
            &c,
        );
        assert_eq!(last, v(r#"{"x":1,"y":2}"#));
        assert_eq!(map["obj.x"], a);
        assert_eq!(map["obj.y"], c);
    }

    #[test]
    fn rejects_integer_like_keys_alongside_a_spread() {
        let mut new_value = Object::new();
        for (key, value) in [
            ("foo", v(r#""a""#)),
            ("...", Value::Bool(true)),
            ("1", v(r#""x""#)),
        ] {
            js_insert(&mut new_value, key.into(), value);
        }
        let error = get_merge_value_result(
            Some(&v(r#"{"1":"base1","foo":"basefoo"}"#)),
            Some(&Value::Object(new_value)),
            None,
            false,
        )
        .unwrap_err();
        assert!(error.to_string().contains("integer-like key"));
        assert!(
            error
                .to_string()
                .starts_with("Object uses an integer-like key (\"1\")")
        );
    }

    #[test]
    fn accepts_integer_like_keys_without_a_spread() {
        assert_eq!(
            merge(
                Some(v(r#"{"1":"base1"}"#)),
                Some(v(r#"{"1":"x","foo":"a"}"#))
            ),
            Some(v(r#"{"1":"x","foo":"a"}"#))
        );
    }

    #[test]
    fn writes_the_top_level_key_when_both_values_are_absent() {
        let mut map = SourceMap::new();
        let source = info("a.json", "plugin-a");
        let result = get_merge_value_result(
            None,
            None,
            Some(SourceMapContext {
                source_map: &mut map,
                key: "k",
                source_information: &source,
            }),
            false,
        )
        .unwrap();
        assert_eq!(result, None);
        assert_eq!(map["k"], source);
    }

    #[test]
    fn defers_unresolvable_spreads() {
        assert_eq!(
            get_merge_value_result(None, Some(&v(r#"["a","..."]"#)), None, true).unwrap(),
            Some(v(r#"["a","..."]"#))
        );
        assert_eq!(
            get_merge_value_result(None, Some(&v(r#"{"a":1,"...":true,"b":2}"#)), None, true)
                .unwrap()
                .map(|value| own_keys(&value)),
            Some(vec!["a".to_string(), "...".to_string(), "b".to_string()])
        );
    }

    #[test]
    fn formats_numbers_like_js() {
        for (n, expected) in [
            (1.0, "1"),
            (-1.5, "-1.5"),
            (1e21, "1e+21"),
            (123456789012345680000.0, "123456789012345680000"),
            (1e-7, "1e-7"),
            (0.000001, "0.000001"),
            (1.25e-10, "1.25e-10"),
            (-0.0, "0"),
        ] {
            assert_eq!(js_number_to_string(n), expected);
        }
        assert_eq!(bigint_to_string(true, &[0, 1]), "-18446744073709551616");
    }
}
