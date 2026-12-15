//! A JS value as `JSON.stringify` sees it, plus BigInt.

use indexmap::IndexMap;
use serde::de::{self, MapAccess, SeqAccess, Visitor};
use serde::ser::{self, SerializeMap, SerializeSeq};
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use std::fmt;

#[derive(Debug, Clone, PartialEq, Default)]
pub enum DaemonValue {
    #[default]
    Null,
    Bool(bool),
    Number(f64),
    /// Little-endian 64-bit words.
    BigInt {
        negative: bool,
        words: Vec<u64>,
    },
    String(String),
    Array(Vec<DaemonValue>),
    Object(IndexMap<String, DaemonValue>),
}

/// Deeper than any message Nx sends, shallow enough to refuse a cycle.
pub const MAX_DEPTH: usize = 512;

impl DaemonValue {
    pub fn get(&self, key: &str) -> Option<&DaemonValue> {
        self.as_object()?.get(key)
    }

    pub fn as_object(&self) -> Option<&IndexMap<String, DaemonValue>> {
        match self {
            DaemonValue::Object(map) => Some(map),
            _ => None,
        }
    }

    pub fn as_array(&self) -> Option<&[DaemonValue]> {
        match self {
            DaemonValue::Array(items) => Some(items),
            _ => None,
        }
    }

    pub fn as_str(&self) -> Option<&str> {
        match self {
            DaemonValue::String(s) => Some(s),
            _ => None,
        }
    }

    pub fn as_bool(&self) -> Option<bool> {
        match self {
            DaemonValue::Bool(b) => Some(*b),
            _ => None,
        }
    }

    /// Whether JavaScript treats the value as true.
    pub fn is_truthy(&self) -> bool {
        match self {
            DaemonValue::Null => false,
            DaemonValue::Bool(b) => *b,
            DaemonValue::Number(n) => *n != 0.0 && !n.is_nan(),
            DaemonValue::BigInt { words, .. } => words.iter().any(|word| *word != 0),
            DaemonValue::String(s) => !s.is_empty(),
            DaemonValue::Array(_) | DaemonValue::Object(_) => true,
        }
    }

    pub fn is_null(&self) -> bool {
        matches!(self, DaemonValue::Null)
    }

    /// Whether JSON can carry the value; a BigInt needs MessagePack.
    pub fn is_json_safe(&self) -> bool {
        match self {
            DaemonValue::BigInt { .. } => false,
            DaemonValue::Array(items) => items.iter().all(DaemonValue::is_json_safe),
            DaemonValue::Object(map) => map.values().all(DaemonValue::is_json_safe),
            _ => true,
        }
    }
}

impl Serialize for DaemonValue {
    fn serialize<S: Serializer>(&self, serializer: S) -> std::result::Result<S::Ok, S::Error> {
        match self {
            DaemonValue::Null => serializer.serialize_unit(),
            DaemonValue::Bool(b) => serializer.serialize_bool(*b),
            // As `JSON.stringify`: integers without a fraction, and null for
            // NaN and infinities.
            DaemonValue::Number(n) if !n.is_finite() => serializer.serialize_unit(),
            DaemonValue::Number(n) if n.fract() == 0.0 && n.abs() < 9_007_199_254_740_992.0 => {
                serializer.serialize_i64(*n as i64)
            }
            DaemonValue::Number(n) => serializer.serialize_f64(*n),
            DaemonValue::BigInt { negative, words } if !serializer.is_human_readable() => {
                serializer
                    .serialize_newtype_struct(BIGINT, &RawBytes(&bigint_bytes(*negative, words)))
            }
            DaemonValue::BigInt { .. } => {
                Err(ser::Error::custom("a BigInt cannot be written as JSON"))
            }
            DaemonValue::String(s) => serializer.serialize_str(s),
            DaemonValue::Array(items) => {
                let mut seq = serializer.serialize_seq(Some(items.len()))?;
                for item in items {
                    seq.serialize_element(item)?;
                }
                seq.end()
            }
            DaemonValue::Object(entries) => {
                let mut map = serializer.serialize_map(Some(entries.len()))?;
                for (key, value) in entries {
                    map.serialize_entry(key, value)?;
                }
                map.end()
            }
        }
    }
}

impl<'de> Deserialize<'de> for DaemonValue {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> std::result::Result<Self, D::Error> {
        deserializer.deserialize_any(DaemonValueVisitor)
    }
}

struct DaemonValueVisitor;

impl<'de> Visitor<'de> for DaemonValueVisitor {
    type Value = DaemonValue;

    fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str("a JSON value")
    }

    fn visit_unit<E>(self) -> std::result::Result<DaemonValue, E> {
        Ok(DaemonValue::Null)
    }

    fn visit_none<E>(self) -> std::result::Result<DaemonValue, E> {
        Ok(DaemonValue::Null)
    }

    fn visit_some<D: Deserializer<'de>>(
        self,
        deserializer: D,
    ) -> std::result::Result<DaemonValue, D::Error> {
        Deserialize::deserialize(deserializer)
    }

    fn visit_bool<E>(self, b: bool) -> std::result::Result<DaemonValue, E> {
        Ok(DaemonValue::Bool(b))
    }

    fn visit_i64<E>(self, n: i64) -> std::result::Result<DaemonValue, E> {
        Ok(DaemonValue::Number(n as f64))
    }

    fn visit_u64<E>(self, n: u64) -> std::result::Result<DaemonValue, E> {
        Ok(DaemonValue::Number(n as f64))
    }

    fn visit_f64<E>(self, n: f64) -> std::result::Result<DaemonValue, E> {
        Ok(DaemonValue::Number(n))
    }

    fn visit_str<E>(self, s: &str) -> std::result::Result<DaemonValue, E> {
        Ok(DaemonValue::String(s.to_owned()))
    }

    fn visit_string<E>(self, s: String) -> std::result::Result<DaemonValue, E> {
        Ok(DaemonValue::String(s))
    }

    /// A BigInt, as a non-human-readable deserializer hands it over.
    fn visit_newtype_struct<D: Deserializer<'de>>(
        self,
        deserializer: D,
    ) -> std::result::Result<DaemonValue, D::Error> {
        deserializer.deserialize_bytes(BigIntVisitor)
    }

    /// As the JS decoder reads binary into a Buffer, whose JSON is its bytes.
    fn visit_bytes<E>(self, bytes: &[u8]) -> std::result::Result<DaemonValue, E> {
        Ok(DaemonValue::Array(
            bytes
                .iter()
                .map(|b| DaemonValue::Number(f64::from(*b)))
                .collect(),
        ))
    }

    fn visit_seq<A: SeqAccess<'de>>(
        self,
        mut seq: A,
    ) -> std::result::Result<DaemonValue, A::Error> {
        let mut items = Vec::with_capacity(seq.size_hint().unwrap_or(0));
        while let Some(item) = seq.next_element()? {
            items.push(item);
        }
        Ok(DaemonValue::Array(items))
    }

    fn visit_map<A: MapAccess<'de>>(
        self,
        mut map: A,
    ) -> std::result::Result<DaemonValue, A::Error> {
        let mut entries = IndexMap::with_capacity(map.size_hint().unwrap_or(0));
        while let Some((key, value)) = map.next_entry::<String, DaemonValue>()? {
            entries.insert(key, value);
        }
        Ok(DaemonValue::Object(entries))
    }
}

struct BigIntVisitor;

impl<'de> Visitor<'de> for BigIntVisitor {
    type Value = DaemonValue;

    fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str("a BigInt's sign byte and little-endian words")
    }

    fn visit_bytes<E: de::Error>(self, bytes: &[u8]) -> std::result::Result<DaemonValue, E> {
        bigint_from_bytes(bytes).ok_or_else(|| E::custom("malformed BigInt"))
    }
}

impl DaemonValue {
    /// Reads a type `serde` can read from the value.
    pub fn deserialize_into<T: de::DeserializeOwned>(&self) -> serde_json::Result<T> {
        serde_json::from_value(serde_json::to_value(self)?)
    }
}

/// Marks a BigInt for a serializer that is not human-readable: a sign byte,
/// then little-endian 64-bit words, the layout of the MessagePack BigInt
/// extension.
pub const BIGINT: &str = "$nx::BigInt";

pub fn bigint_bytes(negative: bool, words: &[u64]) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(1 + words.len() * 8);
    bytes.push(u8::from(negative));
    for word in words {
        bytes.extend_from_slice(&word.to_le_bytes());
    }
    bytes
}

pub fn bigint_from_bytes(bytes: &[u8]) -> Option<DaemonValue> {
    let (&sign, words) = bytes.split_first()?;
    if words.is_empty() || words.len() % 8 != 0 {
        return None;
    }
    Some(DaemonValue::BigInt {
        negative: sign != 0,
        words: words
            .chunks_exact(8)
            .map(|word| u64::from_le_bytes(word.try_into().unwrap()))
            .collect(),
    })
}

struct RawBytes<'a>(&'a [u8]);

impl Serialize for RawBytes<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> std::result::Result<S::Ok, S::Error> {
        serializer.serialize_bytes(self.0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn writes_json_as_json_stringify_does() {
        let value: DaemonValue =
            serde_json::from_str(r#"{"b":1,"a":[1.5,null,"x"],"n":-0}"#).unwrap();

        assert_eq!(
            serde_json::to_string(&value).unwrap(),
            r#"{"b":1,"a":[1.5,null,"x"],"n":0}"#
        );
        assert_eq!(
            serde_json::to_string(&DaemonValue::Number(f64::NAN)).unwrap(),
            "null"
        );
    }

    #[test]
    fn refuses_to_write_a_bigint_as_json() {
        let value = DaemonValue::Array(vec![DaemonValue::BigInt {
            negative: false,
            words: vec![1],
        }]);

        assert!(!value.is_json_safe());
        assert!(serde_json::to_string(&value).is_err());
    }

    #[test]
    fn writes_a_message_with_a_bigint_as_message_pack() {
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Message {
            run_id: String,
            data: DaemonValue,
        }
        let bigint = DaemonValue::BigInt {
            negative: true,
            words: vec![u64::MAX, 1],
        };
        let message = Message {
            run_id: "r".into(),
            data: DaemonValue::Array(vec![bigint.clone()]),
        };

        assert!(serde_json::to_string(&message).is_err());
        let payload = super::super::message_pack::encode(&message).unwrap();
        let value: DaemonValue = super::super::message_pack::deserialize(&payload, None).unwrap();
        assert_eq!(value.get("runId").and_then(DaemonValue::as_str), Some("r"));
        assert_eq!(value.get("data"), Some(&DaemonValue::Array(vec![bigint])));
    }
}
