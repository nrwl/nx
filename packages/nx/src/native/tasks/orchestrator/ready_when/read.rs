//! Reads of `readyWhen` tokens' values, as JS sees them.

use std::borrow::Cow;
use std::collections::HashMap;

use serde_json::Value;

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

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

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
}
