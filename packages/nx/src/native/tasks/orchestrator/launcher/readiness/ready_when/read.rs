//! Reads of `readyWhen` tokens' values, as JS sees them.

use std::borrow::Cow;

use serde_json::Value;

/// Walks a dotted path through objects and arrays; strings have no properties
/// here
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
        Cow::Borrowed(Value::Array(items)) => key
            .parse()
            .ok()
            .and_then(|i: usize| items.get(i).map(Cow::Borrowed)),
        _ => None,
    }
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
        assert_eq!(read("a.b.1.length"), None);
        assert_eq!(read("a.b.1.1"), None);
        assert_eq!(read("a.b.01"), Some(json!("xy")));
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
}
