//! Converts between serde types and `DaemonValue` in memory, with the same
//! rules as the JS conversion, so typed and untyped Rust code can share
//! values without encoding them.

use serde::Serialize;
use serde::de::{self, DeserializeOwned, IntoDeserializer, Visitor};
use std::fmt;

use super::decode::Sink;
use super::sink_serializer::SinkSerializer;
use super::value::DaemonValue;

#[derive(Debug)]
pub struct ValueError(String);

impl fmt::Display for ValueError {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for ValueError {}

impl de::Error for ValueError {
    fn custom<T: fmt::Display>(message: T) -> Self {
        ValueError(message.to_string())
    }
}

/// The value `JSON.stringify` would make of `value`: `None` fields and unit
/// values are left out of objects.
pub fn to_value<T: Serialize + ?Sized>(value: &T) -> Result<DaemonValue, ValueError> {
    value
        .serialize(SinkSerializer::new(&mut ValueSink))
        .map_err(|e| ValueError(e.to_string()))
}

pub fn from_value<T: DeserializeOwned>(value: &DaemonValue) -> Result<T, ValueError> {
    T::deserialize(ValueDeserializer(value))
}

struct ValueSink;

impl Sink for ValueSink {
    type Value = DaemonValue;
    type Key = String;
    fn null(&mut self) -> Result<DaemonValue, String> {
        Ok(DaemonValue::Null)
    }
    fn bool(&mut self, b: bool) -> Result<DaemonValue, String> {
        Ok(DaemonValue::Bool(b))
    }
    fn number(&mut self, n: f64) -> Result<DaemonValue, String> {
        Ok(DaemonValue::Number(n))
    }
    fn bigint(&mut self, negative: bool, words: Vec<u64>) -> Result<DaemonValue, String> {
        Ok(DaemonValue::BigInt { negative, words })
    }
    fn binary(&mut self, _: &[u8]) -> Result<DaemonValue, String> {
        Err("a value cannot hold raw bytes".into())
    }
    fn string(&mut self, s: &str, _: bool) -> Result<DaemonValue, String> {
        Ok(DaemonValue::String(s.into()))
    }
    fn reference(&mut self, _: usize) -> Result<DaemonValue, String> {
        Err("a value cannot hold a string reference".into())
    }
    fn key(&mut self, s: &str, _: bool) -> Result<String, String> {
        Ok(s.into())
    }
    fn key_reference(&mut self, _: usize) -> Result<String, String> {
        Err("a value cannot hold a string reference".into())
    }
    fn array(&mut self, items: Vec<DaemonValue>) -> Result<DaemonValue, String> {
        Ok(DaemonValue::Array(items))
    }
    fn object(&mut self, entries: Vec<(String, DaemonValue)>) -> Result<DaemonValue, String> {
        Ok(DaemonValue::Object(entries.into_iter().collect()))
    }
}

#[derive(Clone, Copy)]
struct ValueDeserializer<'a>(&'a DaemonValue);

impl<'de> IntoDeserializer<'de, ValueError> for ValueDeserializer<'de> {
    type Deserializer = Self;
    fn into_deserializer(self) -> Self {
        self
    }
}

impl<'de> de::Deserializer<'de> for ValueDeserializer<'de> {
    type Error = ValueError;

    fn deserialize_any<V: Visitor<'de>>(self, visitor: V) -> Result<V::Value, ValueError> {
        match self.0 {
            DaemonValue::Null => visitor.visit_unit(),
            DaemonValue::Bool(b) => visitor.visit_bool(*b),
            DaemonValue::Number(n) => {
                if n.fract() == 0.0 && n.abs() < 9_007_199_254_740_992.0 {
                    if *n < 0.0 {
                        visitor.visit_i64(*n as i64)
                    } else {
                        visitor.visit_u64(*n as u64)
                    }
                } else {
                    visitor.visit_f64(*n)
                }
            }
            DaemonValue::BigInt { negative, words } => match (negative, words.as_slice()) {
                (false, [word]) => visitor.visit_u64(*word),
                (true, [word]) if *word <= i64::MAX as u64 + 1 => {
                    visitor.visit_i64((*word as i64).wrapping_neg())
                }
                _ => Err(ValueError("a BigInt does not fit in 64 bits".into())),
            },
            DaemonValue::String(s) => visitor.visit_borrowed_str(s),
            DaemonValue::Array(items) => visitor.visit_seq(de::value::SeqDeserializer::new(
                items.iter().map(ValueDeserializer),
            )),
            DaemonValue::Object(entries) => visitor.visit_map(de::value::MapDeserializer::new(
                entries
                    .iter()
                    .map(|(k, v)| (k.as_str(), ValueDeserializer(v))),
            )),
        }
    }

    fn deserialize_option<V: Visitor<'de>>(self, visitor: V) -> Result<V::Value, ValueError> {
        match self.0 {
            DaemonValue::Null => visitor.visit_none(),
            _ => visitor.visit_some(self),
        }
    }

    fn deserialize_newtype_struct<V: Visitor<'de>>(
        self,
        _: &'static str,
        visitor: V,
    ) -> Result<V::Value, ValueError> {
        visitor.visit_newtype_struct(self)
    }

    fn deserialize_enum<V: Visitor<'de>>(
        self,
        _: &'static str,
        _: &'static [&'static str],
        visitor: V,
    ) -> Result<V::Value, ValueError> {
        match self.0 {
            DaemonValue::String(s) => visitor.visit_enum(s.as_str().into_deserializer()),
            DaemonValue::Object(entries) if entries.len() == 1 => {
                let (variant, value) = entries.iter().next().expect("one entry");
                visitor.visit_enum(de::value::MapAccessDeserializer::new(
                    de::value::MapDeserializer::new(std::iter::once((
                        variant.as_str(),
                        ValueDeserializer(value),
                    ))),
                ))
            }
            _ => Err(ValueError("expected an enum".into())),
        }
    }

    serde::forward_to_deserialize_any! {
        bool i8 i16 i32 i64 i128 u8 u16 u32 u64 u128 f32 f64 char str string
        bytes byte_buf unit unit_struct seq tuple tuple_struct map struct
        identifier ignored_any
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::project::ProjectConfiguration;
    use serde_json::json;

    #[test]
    fn round_trips_a_typed_configuration_without_encoding() {
        let json = json!({
            "name": "app",
            "root": "apps/app",
            "projectType": "application",
            "tags": ["a"],
            "targets": { "build": { "executor": "nx:noop", "options": { "x": 1, "y": 1.5 } } },
            "$schema": "s"
        });
        let typed: ProjectConfiguration = serde_json::from_value(json.clone()).unwrap();
        let value = to_value(&typed).unwrap();
        let back: ProjectConfiguration = from_value(&value).unwrap();
        assert_eq!(back, typed);
        assert_eq!(serde_json::to_value(&back).unwrap(), json);
    }
}
