//! Serializes serde values through a `Sink`, with `JSON.stringify`'s rules
//! for what an object leaves out.

use serde::ser::{self, Serialize};
use std::fmt;

use super::decode::Sink;
use super::message_pack::bigint_parts;
use super::value::BIGINT;

type SerializeResult<T> = std::result::Result<T, SerializeError>;

#[derive(Debug)]
pub struct SerializeError(pub String);

impl fmt::Display for SerializeError {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for SerializeError {}

impl ser::Error for SerializeError {
    fn custom<T: fmt::Display>(message: T) -> Self {
        SerializeError(message.to_string())
    }
}

/// Builds a value from a serde value through a `Sink`.
pub struct SinkSerializer<'s, S> {
    sink: &'s mut S,
    /// The next bytes are a BigInt's.
    bigint: bool,
}

fn sink_error(message: String) -> SerializeError {
    SerializeError(message)
}

impl<'s, S: Sink> SinkSerializer<'s, S> {
    pub fn new(sink: &'s mut S) -> Self {
        Self {
            sink,
            bigint: false,
        }
    }

    fn wrap(sink: &mut S, variant: &str, value: S::Value) -> SerializeResult<S::Value> {
        let key = sink.key(variant, false).map_err(sink_error)?;
        sink.object(vec![(key, value)]).map_err(sink_error)
    }
}

impl<'s, S: Sink> ser::Serializer for SinkSerializer<'s, S> {
    type Ok = S::Value;
    type Error = SerializeError;
    type SerializeSeq = SeqBuilder<'s, S>;
    type SerializeTuple = SeqBuilder<'s, S>;
    type SerializeTupleStruct = SeqBuilder<'s, S>;
    type SerializeTupleVariant = SeqBuilder<'s, S>;
    type SerializeMap = MapBuilder<'s, S>;
    type SerializeStruct = MapBuilder<'s, S>;
    type SerializeStructVariant = MapBuilder<'s, S>;

    fn is_human_readable(&self) -> bool {
        false
    }

    fn serialize_bool(self, b: bool) -> SerializeResult<S::Value> {
        self.sink.bool(b).map_err(sink_error)
    }
    fn serialize_i8(self, n: i8) -> SerializeResult<S::Value> {
        self.serialize_f64(f64::from(n))
    }
    fn serialize_i16(self, n: i16) -> SerializeResult<S::Value> {
        self.serialize_f64(f64::from(n))
    }
    fn serialize_i32(self, n: i32) -> SerializeResult<S::Value> {
        self.serialize_f64(f64::from(n))
    }
    fn serialize_i64(self, n: i64) -> SerializeResult<S::Value> {
        self.serialize_f64(n as f64)
    }
    fn serialize_u8(self, n: u8) -> SerializeResult<S::Value> {
        self.serialize_f64(f64::from(n))
    }
    fn serialize_u16(self, n: u16) -> SerializeResult<S::Value> {
        self.serialize_f64(f64::from(n))
    }
    fn serialize_u32(self, n: u32) -> SerializeResult<S::Value> {
        self.serialize_f64(f64::from(n))
    }
    fn serialize_u64(self, n: u64) -> SerializeResult<S::Value> {
        self.serialize_f64(n as f64)
    }
    fn serialize_f32(self, n: f32) -> SerializeResult<S::Value> {
        self.serialize_f64(f64::from(n))
    }
    fn serialize_f64(self, n: f64) -> SerializeResult<S::Value> {
        self.sink.number(n).map_err(sink_error)
    }
    fn serialize_char(self, c: char) -> SerializeResult<S::Value> {
        self.serialize_str(c.encode_utf8(&mut [0; 4]))
    }
    fn serialize_str(self, s: &str) -> SerializeResult<S::Value> {
        self.sink.string(s, false).map_err(sink_error)
    }
    fn serialize_bytes(self, bytes: &[u8]) -> SerializeResult<S::Value> {
        if self.bigint {
            let (negative, words) = bigint_parts(bytes);
            self.sink.bigint(negative, words).map_err(sink_error)
        } else {
            self.sink.binary(bytes).map_err(sink_error)
        }
    }
    fn serialize_none(self) -> SerializeResult<S::Value> {
        self.sink.null().map_err(sink_error)
    }
    fn serialize_some<T: Serialize + ?Sized>(self, value: &T) -> SerializeResult<S::Value> {
        value.serialize(self)
    }
    fn serialize_unit(self) -> SerializeResult<S::Value> {
        self.sink.null().map_err(sink_error)
    }
    fn serialize_unit_struct(self, _name: &'static str) -> SerializeResult<S::Value> {
        self.sink.null().map_err(sink_error)
    }
    fn serialize_unit_variant(
        self,
        _name: &'static str,
        _index: u32,
        variant: &'static str,
    ) -> SerializeResult<S::Value> {
        self.serialize_str(variant)
    }
    fn serialize_newtype_struct<T: Serialize + ?Sized>(
        self,
        name: &'static str,
        value: &T,
    ) -> SerializeResult<S::Value> {
        value.serialize(SinkSerializer {
            sink: self.sink,
            bigint: name == BIGINT,
        })
    }
    fn serialize_newtype_variant<T: Serialize + ?Sized>(
        self,
        _name: &'static str,
        _index: u32,
        variant: &'static str,
        value: &T,
    ) -> SerializeResult<S::Value> {
        let inner = value.serialize(SinkSerializer {
            sink: &mut *self.sink,
            bigint: false,
        })?;
        Self::wrap(self.sink, variant, inner)
    }
    fn serialize_seq(self, len: Option<usize>) -> SerializeResult<SeqBuilder<'s, S>> {
        Ok(SeqBuilder {
            sink: self.sink,
            items: Vec::with_capacity(len.unwrap_or(0)),
            variant: None,
        })
    }
    fn serialize_tuple(self, len: usize) -> SerializeResult<SeqBuilder<'s, S>> {
        self.serialize_seq(Some(len))
    }
    fn serialize_tuple_struct(
        self,
        _name: &'static str,
        len: usize,
    ) -> SerializeResult<SeqBuilder<'s, S>> {
        self.serialize_seq(Some(len))
    }
    fn serialize_tuple_variant(
        self,
        _name: &'static str,
        _index: u32,
        variant: &'static str,
        len: usize,
    ) -> SerializeResult<SeqBuilder<'s, S>> {
        Ok(SeqBuilder {
            sink: self.sink,
            items: Vec::with_capacity(len),
            variant: Some(variant),
        })
    }
    fn serialize_map(self, len: Option<usize>) -> SerializeResult<MapBuilder<'s, S>> {
        Ok(MapBuilder {
            sink: self.sink,
            entries: Vec::with_capacity(len.unwrap_or(0)),
            key: None,
            variant: None,
        })
    }
    fn serialize_struct(
        self,
        _name: &'static str,
        len: usize,
    ) -> SerializeResult<MapBuilder<'s, S>> {
        self.serialize_map(Some(len))
    }
    fn serialize_struct_variant(
        self,
        _name: &'static str,
        _index: u32,
        variant: &'static str,
        len: usize,
    ) -> SerializeResult<MapBuilder<'s, S>> {
        Ok(MapBuilder {
            sink: self.sink,
            entries: Vec::with_capacity(len),
            key: None,
            variant: Some(variant),
        })
    }
}

pub struct SeqBuilder<'s, S: Sink> {
    sink: &'s mut S,
    items: Vec<S::Value>,
    variant: Option<&'static str>,
}

impl<S: Sink> SeqBuilder<'_, S> {
    fn push<T: Serialize + ?Sized>(&mut self, value: &T) -> SerializeResult<()> {
        let item = value.serialize(SinkSerializer {
            sink: &mut *self.sink,
            bigint: false,
        })?;
        self.items.push(item);
        Ok(())
    }

    fn finish(self) -> SerializeResult<S::Value> {
        let array = self.sink.array(self.items).map_err(sink_error)?;
        match self.variant {
            Some(variant) => SinkSerializer::wrap(self.sink, variant, array),
            None => Ok(array),
        }
    }
}

impl<S: Sink> ser::SerializeSeq for SeqBuilder<'_, S> {
    type Ok = S::Value;
    type Error = SerializeError;
    fn serialize_element<T: Serialize + ?Sized>(&mut self, value: &T) -> SerializeResult<()> {
        self.push(value)
    }
    fn end(self) -> SerializeResult<S::Value> {
        self.finish()
    }
}

impl<S: Sink> ser::SerializeTuple for SeqBuilder<'_, S> {
    type Ok = S::Value;
    type Error = SerializeError;
    fn serialize_element<T: Serialize + ?Sized>(&mut self, value: &T) -> SerializeResult<()> {
        self.push(value)
    }
    fn end(self) -> SerializeResult<S::Value> {
        self.finish()
    }
}

impl<S: Sink> ser::SerializeTupleStruct for SeqBuilder<'_, S> {
    type Ok = S::Value;
    type Error = SerializeError;
    fn serialize_field<T: Serialize + ?Sized>(&mut self, value: &T) -> SerializeResult<()> {
        self.push(value)
    }
    fn end(self) -> SerializeResult<S::Value> {
        self.finish()
    }
}

impl<S: Sink> ser::SerializeTupleVariant for SeqBuilder<'_, S> {
    type Ok = S::Value;
    type Error = SerializeError;
    fn serialize_field<T: Serialize + ?Sized>(&mut self, value: &T) -> SerializeResult<()> {
        self.push(value)
    }
    fn end(self) -> SerializeResult<S::Value> {
        self.finish()
    }
}

pub struct MapBuilder<'s, S: Sink> {
    sink: &'s mut S,
    entries: Vec<(S::Key, S::Value)>,
    key: Option<S::Key>,
    variant: Option<&'static str>,
}

impl<S: Sink> MapBuilder<'_, S> {
    fn value<T: Serialize + ?Sized>(&mut self, value: &T) -> SerializeResult<S::Value> {
        value.serialize(SinkSerializer {
            sink: &mut *self.sink,
            bigint: false,
        })
    }

    fn finish(self) -> SerializeResult<S::Value> {
        let object = self.sink.object(self.entries).map_err(sink_error)?;
        match self.variant {
            Some(variant) => SinkSerializer::wrap(self.sink, variant, object),
            None => Ok(object),
        }
    }
}

impl<S: Sink> ser::SerializeMap for MapBuilder<'_, S> {
    type Ok = S::Value;
    type Error = SerializeError;
    fn serialize_key<T: Serialize + ?Sized>(&mut self, key: &T) -> SerializeResult<()> {
        self.key = Some(key.serialize(KeySerializer {
            sink: &mut *self.sink,
        })?);
        Ok(())
    }
    fn serialize_value<T: Serialize + ?Sized>(&mut self, value: &T) -> SerializeResult<()> {
        let key = self
            .key
            .take()
            .ok_or_else(|| SerializeError("A map value was written before its key".into()))?;
        let value = self.value(value)?;
        self.entries.push((key, value));
        Ok(())
    }
    fn end(self) -> SerializeResult<S::Value> {
        self.finish()
    }
}

impl<S: Sink> ser::SerializeStruct for MapBuilder<'_, S> {
    type Ok = S::Value;
    type Error = SerializeError;
    fn serialize_field<T: Serialize + ?Sized>(
        &mut self,
        name: &'static str,
        value: &T,
    ) -> SerializeResult<()> {
        let key = self.sink.key(name, false).map_err(sink_error)?;
        let value = self.value(value)?;
        self.entries.push((key, value));
        Ok(())
    }
    fn end(self) -> SerializeResult<S::Value> {
        self.finish()
    }
}

impl<S: Sink> ser::SerializeStructVariant for MapBuilder<'_, S> {
    type Ok = S::Value;
    type Error = SerializeError;
    fn serialize_field<T: Serialize + ?Sized>(
        &mut self,
        name: &'static str,
        value: &T,
    ) -> SerializeResult<()> {
        ser::SerializeStruct::serialize_field(self, name, value)
    }
    fn end(self) -> SerializeResult<S::Value> {
        self.finish()
    }
}

/// An object key: a string, or a number written as `JSON.stringify` keys it.
struct KeySerializer<'s, S> {
    sink: &'s mut S,
}

impl<S: Sink> KeySerializer<'_, S> {
    fn key(self, s: &str) -> SerializeResult<S::Key> {
        self.sink.key(s, false).map_err(sink_error)
    }
}

fn key_error<T>() -> SerializeResult<T> {
    Err(SerializeError(
        "An object key must be a string or a number".into(),
    ))
}

impl<S: Sink> ser::Serializer for KeySerializer<'_, S> {
    type Ok = S::Key;
    type Error = SerializeError;
    type SerializeSeq = ser::Impossible<S::Key, SerializeError>;
    type SerializeTuple = ser::Impossible<S::Key, SerializeError>;
    type SerializeTupleStruct = ser::Impossible<S::Key, SerializeError>;
    type SerializeTupleVariant = ser::Impossible<S::Key, SerializeError>;
    type SerializeMap = ser::Impossible<S::Key, SerializeError>;
    type SerializeStruct = ser::Impossible<S::Key, SerializeError>;
    type SerializeStructVariant = ser::Impossible<S::Key, SerializeError>;

    fn serialize_str(self, s: &str) -> SerializeResult<S::Key> {
        self.key(s)
    }
    fn serialize_char(self, c: char) -> SerializeResult<S::Key> {
        self.key(c.encode_utf8(&mut [0; 4]))
    }
    fn serialize_unit_variant(
        self,
        _name: &'static str,
        _index: u32,
        variant: &'static str,
    ) -> SerializeResult<S::Key> {
        self.key(variant)
    }
    fn serialize_newtype_struct<T: Serialize + ?Sized>(
        self,
        _name: &'static str,
        value: &T,
    ) -> SerializeResult<S::Key> {
        value.serialize(self)
    }
    fn serialize_bool(self, b: bool) -> SerializeResult<S::Key> {
        self.key(if b { "true" } else { "false" })
    }
    fn serialize_i8(self, n: i8) -> SerializeResult<S::Key> {
        self.key(&n.to_string())
    }
    fn serialize_i16(self, n: i16) -> SerializeResult<S::Key> {
        self.key(&n.to_string())
    }
    fn serialize_i32(self, n: i32) -> SerializeResult<S::Key> {
        self.key(&n.to_string())
    }
    fn serialize_i64(self, n: i64) -> SerializeResult<S::Key> {
        self.key(&n.to_string())
    }
    fn serialize_u8(self, n: u8) -> SerializeResult<S::Key> {
        self.key(&n.to_string())
    }
    fn serialize_u16(self, n: u16) -> SerializeResult<S::Key> {
        self.key(&n.to_string())
    }
    fn serialize_u32(self, n: u32) -> SerializeResult<S::Key> {
        self.key(&n.to_string())
    }
    fn serialize_u64(self, n: u64) -> SerializeResult<S::Key> {
        self.key(&n.to_string())
    }
    fn serialize_f32(self, n: f32) -> SerializeResult<S::Key> {
        self.key(&n.to_string())
    }
    fn serialize_f64(self, n: f64) -> SerializeResult<S::Key> {
        self.key(&n.to_string())
    }
    fn serialize_bytes(self, _: &[u8]) -> SerializeResult<S::Key> {
        key_error()
    }
    fn serialize_none(self) -> SerializeResult<S::Key> {
        key_error()
    }
    fn serialize_some<T: Serialize + ?Sized>(self, value: &T) -> SerializeResult<S::Key> {
        value.serialize(self)
    }
    fn serialize_unit(self) -> SerializeResult<S::Key> {
        key_error()
    }
    fn serialize_unit_struct(self, _: &'static str) -> SerializeResult<S::Key> {
        key_error()
    }
    fn serialize_newtype_variant<T: Serialize + ?Sized>(
        self,
        _: &'static str,
        _: u32,
        _: &'static str,
        _: &T,
    ) -> SerializeResult<S::Key> {
        key_error()
    }
    fn serialize_seq(self, _: Option<usize>) -> SerializeResult<Self::SerializeSeq> {
        key_error()
    }
    fn serialize_tuple(self, _: usize) -> SerializeResult<Self::SerializeTuple> {
        key_error()
    }
    fn serialize_tuple_struct(
        self,
        _: &'static str,
        _: usize,
    ) -> SerializeResult<Self::SerializeTupleStruct> {
        key_error()
    }
    fn serialize_tuple_variant(
        self,
        _: &'static str,
        _: u32,
        _: &'static str,
        _: usize,
    ) -> SerializeResult<Self::SerializeTupleVariant> {
        key_error()
    }
    fn serialize_map(self, _: Option<usize>) -> SerializeResult<Self::SerializeMap> {
        key_error()
    }
    fn serialize_struct(self, _: &'static str, _: usize) -> SerializeResult<Self::SerializeStruct> {
        key_error()
    }
    fn serialize_struct_variant(
        self,
        _: &'static str,
        _: u32,
        _: &'static str,
        _: usize,
    ) -> SerializeResult<Self::SerializeStructVariant> {
        key_error()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ipc::value::DaemonValue;
    use indexmap::IndexMap;
    use serde::{Deserialize, Serialize};

    /// Builds a `DaemonValue`, so what `SinkSerializer` hands a sink can be
    /// compared with what serde_json makes of the same value.
    struct ValueSink;

    impl Sink for ValueSink {
        type Value = DaemonValue;
        type Key = String;
        fn null(&mut self) -> std::result::Result<DaemonValue, String> {
            Ok(DaemonValue::Null)
        }
        fn bool(&mut self, b: bool) -> std::result::Result<DaemonValue, String> {
            Ok(DaemonValue::Bool(b))
        }
        fn number(&mut self, n: f64) -> std::result::Result<DaemonValue, String> {
            Ok(DaemonValue::Number(n))
        }
        fn bigint(
            &mut self,
            negative: bool,
            words: Vec<u64>,
        ) -> std::result::Result<DaemonValue, String> {
            Ok(DaemonValue::BigInt { negative, words })
        }
        fn binary(&mut self, _: &[u8]) -> std::result::Result<DaemonValue, String> {
            Err("binary".into())
        }
        fn string(&mut self, s: &str, _: bool) -> std::result::Result<DaemonValue, String> {
            Ok(DaemonValue::String(s.into()))
        }
        fn reference(&mut self, _: usize) -> std::result::Result<DaemonValue, String> {
            Err("reference".into())
        }
        fn key(&mut self, s: &str, _: bool) -> std::result::Result<String, String> {
            Ok(s.into())
        }
        fn key_reference(&mut self, _: usize) -> std::result::Result<String, String> {
            Err("reference".into())
        }
        fn array(&mut self, items: Vec<DaemonValue>) -> std::result::Result<DaemonValue, String> {
            Ok(DaemonValue::Array(items))
        }
        fn object(
            &mut self,
            entries: Vec<(String, DaemonValue)>,
        ) -> std::result::Result<DaemonValue, String> {
            Ok(DaemonValue::Object(entries.into_iter().collect()))
        }
    }

    fn built<T: Serialize>(value: &T) -> DaemonValue {
        value
            .serialize(SinkSerializer {
                sink: &mut ValueSink,
                bigint: false,
            })
            .unwrap()
    }

    #[derive(Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Open {
        name: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        description: Option<String>,
        kind: Kind,
        #[serde(flatten)]
        rest: IndexMap<String, DaemonValue>,
    }

    #[derive(Serialize, Deserialize)]
    #[serde(rename_all = "lowercase")]
    enum Kind {
        App,
    }

    #[test]
    fn builds_what_serde_json_would_write() {
        let json = serde_json::json!({
            "name": "app",
            "kind": "app",
            "owner": { "team": "a", "tags": [1, 2.5, null, true] }
        });
        let open: Open = serde_json::from_value(json.clone()).unwrap();

        assert_eq!(built(&open), serde_json::from_value(json).unwrap());
    }

    #[test]
    fn builds_bigints_and_numeric_keys() {
        let bigint = DaemonValue::BigInt {
            negative: true,
            words: vec![u64::MAX, 1],
        };
        assert_eq!(built(&bigint), bigint);
        assert_eq!(
            built(&IndexMap::from([(1u32, true)])),
            DaemonValue::Object(IndexMap::from([("1".into(), DaemonValue::Bool(true))]))
        );
    }

    #[test]
    fn builds_variants_with_content_as_objects() {
        #[derive(Serialize)]
        enum Change {
            Moved { from: String },
        }
        assert_eq!(
            built(&Change::Moved { from: "a".into() }),
            serde_json::from_value(serde_json::json!({ "Moved": { "from": "a" } })).unwrap()
        );
    }
}
