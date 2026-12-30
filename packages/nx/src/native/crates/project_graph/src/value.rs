//! Project configuration values as the TS merge sees them: plain JS values,
//! with an absent key standing for `undefined`.

use indexmap::IndexMap;

pub use nx_ipc::value::DaemonValue as Value;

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
