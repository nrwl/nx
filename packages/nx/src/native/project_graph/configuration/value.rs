//! Project configuration values as the TS merge sees them: plain JS values,
//! with an absent key standing for `undefined`.

use indexmap::IndexMap;

pub use crate::native::ipc::value::DaemonValue as Value;

pub type Object = IndexMap<String, Value>;

/// `isObject` in project-configuration/utils.ts: an object that is not an array.
pub fn is_object(value: &Value) -> bool {
    matches!(value, Value::Object(_))
}

pub fn as_object(value: &Value) -> Option<&Object> {
    match value {
        Value::Object(object) => Some(object),
        _ => None,
    }
}

pub fn as_object_mut(value: &mut Value) -> Option<&mut Object> {
    match value {
        Value::Object(object) => Some(object),
        _ => None,
    }
}

/// The keys and values `{ ...value }` copies, which `for...in` also visits.
/// Arrays and strings give their indices; other primitives give nothing.
pub fn spread_entries(value: &Value) -> Vec<(String, Value)> {
    match value {
        Value::Object(object) => object.iter().map(|(k, v)| (k.clone(), v.clone())).collect(),
        Value::Array(items) => items
            .iter()
            .enumerate()
            .map(|(i, v)| (i.to_string(), v.clone()))
            .collect(),
        Value::String(text) => text
            .encode_utf16()
            .enumerate()
            .map(|(i, unit)| {
                (
                    i.to_string(),
                    Value::String(String::from_utf16_lossy(&[unit])),
                )
            })
            .collect(),
        _ => vec![],
    }
}

/// Whether a key is an array index, which JS enumerates before every other key.
pub fn is_integer_like(key: &str) -> bool {
    key == "0"
        || (!key.is_empty()
            && !key.starts_with('0')
            && key.len() <= 10
            && key.bytes().all(|b| b.is_ascii_digit())
            && key.parse::<u64>().is_ok_and(|n| n < u32::MAX as u64))
}

/// `object[key] = value`: an existing key keeps its place, a new array-index
/// key joins the leading indexes in ascending order, and any other new key
/// goes last.
pub fn js_insert(object: &mut Object, key: String, value: Value) {
    if let Some(existing) = object.get_mut(&key) {
        *existing = value;
        return;
    }
    if !is_integer_like(&key) {
        object.insert(key, value);
        return;
    }
    let index: u64 = key.parse().expect("integer-like keys parse");
    let position = object
        .keys()
        .take_while(|k| is_integer_like(k) && k.parse::<u64>().is_ok_and(|n| n < index))
        .count();
    object.shift_insert(position, key, value);
}

/// `Object.is` for the primitives the merge compares.
pub fn same_value(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(a), Value::Number(b)) => {
            a.to_bits() == b.to_bits() || (a.is_nan() && b.is_nan())
        }
        _ => a == b,
    }
}

/// `typeof value === 'object'`, which includes `null` and arrays.
pub fn is_typeof_object(value: &Value) -> bool {
    matches!(value, Value::Null | Value::Object(_) | Value::Array(_))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inserts_keys_in_js_enumeration_order() {
        let mut object = Object::new();
        for key in ["b", "10", "a", "2", "0", "01"] {
            js_insert(&mut object, key.into(), Value::Null);
        }
        let keys: Vec<&str> = object.keys().map(String::as_str).collect();
        assert_eq!(keys, ["0", "2", "10", "b", "a", "01"]);
    }

    #[test]
    fn reassigning_keeps_the_original_position() {
        let mut object = Object::new();
        js_insert(&mut object, "a".into(), Value::Bool(true));
        js_insert(&mut object, "b".into(), Value::Bool(true));
        js_insert(&mut object, "a".into(), Value::Bool(false));
        assert_eq!(object.keys().collect::<Vec<_>>(), ["a", "b"]);
        assert_eq!(object["a"], Value::Bool(false));
    }

    #[test]
    fn same_value_follows_object_is() {
        assert!(same_value(
            &Value::Number(f64::NAN),
            &Value::Number(f64::NAN)
        ));
        assert!(!same_value(&Value::Number(0.0), &Value::Number(-0.0)));
        assert!(same_value(
            &Value::String("x".into()),
            &Value::String("x".into())
        ));
    }
}
