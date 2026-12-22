//! Serde forms of small TypeScript types that several config types use.

use serde::de::{Error as _, Unexpected};
use serde::{Deserialize, Deserializer, Serialize, Serializer};

/// A boolean literal type such as `true` or `false` in TS.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct BoolLiteral<const V: bool>;

pub type True = BoolLiteral<true>;
pub type False = BoolLiteral<false>;

impl<const V: bool> Serialize for BoolLiteral<V> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_bool(V)
    }
}

impl<'de, const V: bool> Deserialize<'de> for BoolLiteral<V> {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let value = bool::deserialize(deserializer)?;
        if value == V {
            Ok(BoolLiteral)
        } else {
            Err(D::Error::invalid_value(
                Unexpected::Bool(value),
                &if V { "true" } else { "false" },
            ))
        }
    }
}

/// A field that one form of a type requires and another makes optional.
pub trait MaybeAbsent {
    fn is_absent(&self) -> bool {
        false
    }
}

impl MaybeAbsent for String {}

impl<T> MaybeAbsent for Option<T> {
    fn is_absent(&self) -> bool {
        self.is_none()
    }
}

/// `string | string[]`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum StringOrStrings {
    String(String),
    Strings(Vec<String>),
}

/// `string | number`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum StringOrNumber {
    Number(f64),
    String(String),
}

/// `boolean | T`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum BooleanOr<T> {
    Bool(bool),
    Value(T),
}

/// `true | T`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum TrueOr<T> {
    True(True),
    Value(T),
}

/// `string | false`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum StringOrFalse {
    False(False),
    String(String),
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn literal_booleans_reject_the_other_value() {
        assert!(serde_json::from_value::<True>(json!(false)).is_err());
        assert!(serde_json::from_value::<False>(json!(true)).is_err());
    }
}
