//! Reads a JSON or MessagePack payload straight into a `Sink`, so a JS caller
//! gets its values without an intermediate tree. A MessagePack reference
//! reaches the sink as the literal's index, so it can reuse what it built.

use serde::de::{self, DeserializeSeed, MapAccess, SeqAccess, Visitor};
use std::fmt;

use super::message_pack::{MAX_DEPTH, MESSAGE_PACK_MARKER, Reader, Token, bigint_parts};

pub type Result<T> = std::result::Result<T, String>;

/// Builds values as a payload is read. MessagePack numbers every string
/// literal, keys included, in the order it is written; a reference names an
/// earlier literal by that number.
pub trait Sink {
    type Value;
    type Key;
    fn null(&mut self) -> Result<Self::Value>;
    fn bool(&mut self, b: bool) -> Result<Self::Value>;
    fn number(&mut self, n: f64) -> Result<Self::Value>;
    fn bigint(&mut self, negative: bool, words: Vec<u64>) -> Result<Self::Value>;
    fn binary(&mut self, bytes: &[u8]) -> Result<Self::Value>;
    /// `literal` when MessagePack numbered it.
    fn string(&mut self, s: &str, literal: bool) -> Result<Self::Value>;
    fn reference(&mut self, index: usize) -> Result<Self::Value>;
    fn key(&mut self, s: &str, literal: bool) -> Result<Self::Key>;
    fn key_reference(&mut self, index: usize) -> Result<Self::Key>;
    fn array(&mut self, items: Vec<Self::Value>) -> Result<Self::Value>;
    fn object(&mut self, entries: Vec<(Self::Key, Self::Value)>) -> Result<Self::Value>;
}

pub fn decode<S: Sink>(payload: &[u8], sink: &mut S) -> Result<S::Value> {
    match payload.first() {
        Some(&MESSAGE_PACK_MARKER) => {
            let mut reader = Reader::new(payload).map_err(|e| e.to_string())?;
            let value = message_pack_value(&mut reader, sink, 0)?;
            reader.finish().map_err(|e| e.to_string())?;
            Ok(value)
        }
        Some(0xff) => {
            Err("The Nx daemon sent a v8-serialized message, which only Node can read".into())
        }
        _ => {
            let mut deserializer = serde_json::Deserializer::from_slice(payload);
            let value = SinkSeed(sink)
                .deserialize(&mut deserializer)
                .map_err(|e| e.to_string())?;
            deserializer.end().map_err(|e| e.to_string())?;
            Ok(value)
        }
    }
}

fn message_pack_value<S: Sink>(
    reader: &mut Reader,
    sink: &mut S,
    depth: usize,
) -> Result<S::Value> {
    let token = reader.token().map_err(|e| e.to_string())?;
    if matches!(token, Token::Array(_) | Token::Map(_)) && depth >= MAX_DEPTH {
        return Err(format!(
            "MessagePack payload is nested deeper than {MAX_DEPTH} levels"
        ));
    }
    match token {
        Token::Nil => sink.null(),
        Token::Bool(b) => sink.bool(b),
        Token::UInt(n) => sink.number(n as f64),
        Token::Int(n) => sink.number(n as f64),
        Token::Float(n) => sink.number(n),
        Token::Str(s) => sink.string(s, true),
        Token::Ref(index) => sink.reference(index),
        Token::BigInt(bytes) => {
            let (negative, words) = bigint_parts(bytes);
            sink.bigint(negative, words)
        }
        Token::Bin(bytes) => sink.binary(bytes),
        Token::Array(len) => {
            let mut items = Vec::with_capacity(len.min(reader.remaining()));
            for _ in 0..len {
                items.push(message_pack_value(reader, sink, depth + 1)?);
            }
            sink.array(items)
        }
        Token::Map(len) => {
            let mut entries = Vec::with_capacity(len.min(reader.remaining() / 2));
            for _ in 0..len {
                let key = match reader.token().map_err(|e| e.to_string())? {
                    Token::Str(s) => sink.key(s, true)?,
                    Token::Ref(index) => sink.key_reference(index)?,
                    _ => return Err("A MessagePack map key must be a string".into()),
                };
                entries.push((key, message_pack_value(reader, sink, depth + 1)?));
            }
            sink.object(entries)
        }
    }
}

struct SinkSeed<'s, S>(&'s mut S);

impl<'de, S: Sink> DeserializeSeed<'de> for SinkSeed<'_, S> {
    type Value = S::Value;

    fn deserialize<D: de::Deserializer<'de>>(
        self,
        deserializer: D,
    ) -> std::result::Result<S::Value, D::Error> {
        deserializer.deserialize_any(SinkVisitor(self.0))
    }
}

struct KeySeed<'s, S>(&'s mut S);

impl<'de, S: Sink> DeserializeSeed<'de> for KeySeed<'_, S> {
    type Value = S::Key;

    fn deserialize<D: de::Deserializer<'de>>(
        self,
        deserializer: D,
    ) -> std::result::Result<S::Key, D::Error> {
        deserializer.deserialize_str(KeyVisitor(self.0))
    }
}

struct KeyVisitor<'s, S>(&'s mut S);

impl<'de, S: Sink> Visitor<'de> for KeyVisitor<'_, S> {
    type Value = S::Key;

    fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str("a string key")
    }

    fn visit_str<E: de::Error>(self, s: &str) -> std::result::Result<S::Key, E> {
        self.0.key(s, false).map_err(E::custom)
    }
}

struct SinkVisitor<'s, S>(&'s mut S);

impl<'de, S: Sink> Visitor<'de> for SinkVisitor<'_, S> {
    type Value = S::Value;

    fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str("a JSON value")
    }

    fn visit_unit<E: de::Error>(self) -> std::result::Result<S::Value, E> {
        self.0.null().map_err(E::custom)
    }

    fn visit_bool<E: de::Error>(self, b: bool) -> std::result::Result<S::Value, E> {
        self.0.bool(b).map_err(E::custom)
    }

    fn visit_i64<E: de::Error>(self, n: i64) -> std::result::Result<S::Value, E> {
        self.0.number(n as f64).map_err(E::custom)
    }

    fn visit_u64<E: de::Error>(self, n: u64) -> std::result::Result<S::Value, E> {
        self.0.number(n as f64).map_err(E::custom)
    }

    fn visit_f64<E: de::Error>(self, n: f64) -> std::result::Result<S::Value, E> {
        self.0.number(n).map_err(E::custom)
    }

    fn visit_str<E: de::Error>(self, s: &str) -> std::result::Result<S::Value, E> {
        self.0.string(s, false).map_err(E::custom)
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> std::result::Result<S::Value, A::Error> {
        let mut items = Vec::with_capacity(seq.size_hint().unwrap_or(0));
        while let Some(item) = seq.next_element_seed(SinkSeed(&mut *self.0))? {
            items.push(item);
        }
        self.0.array(items).map_err(de::Error::custom)
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> std::result::Result<S::Value, A::Error> {
        let mut entries = Vec::with_capacity(map.size_hint().unwrap_or(0));
        while let Some(key) = map.next_key_seed(KeySeed(&mut *self.0))? {
            entries.push((key, map.next_value_seed(SinkSeed(&mut *self.0))?));
        }
        self.0.object(entries).map_err(de::Error::custom)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::native::daemon::message_pack::{deserialize, encode};
    use crate::native::daemon::value::DaemonValue;
    use indexmap::IndexMap;

    /// Builds a `DaemonValue`, so the JS driver can be checked against the
    /// serde reader Rust callers use.
    #[derive(Default)]
    struct ValueSink {
        literals: Vec<String>,
    }

    impl Sink for ValueSink {
        type Value = DaemonValue;
        type Key = String;

        fn null(&mut self) -> Result<DaemonValue> {
            Ok(DaemonValue::Null)
        }
        fn bool(&mut self, b: bool) -> Result<DaemonValue> {
            Ok(DaemonValue::Bool(b))
        }
        fn number(&mut self, n: f64) -> Result<DaemonValue> {
            Ok(DaemonValue::Number(n))
        }
        fn bigint(&mut self, negative: bool, words: Vec<u64>) -> Result<DaemonValue> {
            Ok(DaemonValue::BigInt { negative, words })
        }
        fn binary(&mut self, bytes: &[u8]) -> Result<DaemonValue> {
            Ok(DaemonValue::Array(
                bytes
                    .iter()
                    .map(|b| DaemonValue::Number(f64::from(*b)))
                    .collect(),
            ))
        }
        fn string(&mut self, s: &str, literal: bool) -> Result<DaemonValue> {
            self.key(s, literal).map(DaemonValue::String)
        }
        fn reference(&mut self, index: usize) -> Result<DaemonValue> {
            self.key_reference(index).map(DaemonValue::String)
        }
        fn key(&mut self, s: &str, literal: bool) -> Result<String> {
            if literal {
                self.literals.push(s.to_owned());
            }
            Ok(s.to_owned())
        }
        fn key_reference(&mut self, index: usize) -> Result<String> {
            self.literals
                .get(index)
                .cloned()
                .ok_or_else(|| format!("no string {index}"))
        }
        fn array(&mut self, items: Vec<DaemonValue>) -> Result<DaemonValue> {
            Ok(DaemonValue::Array(items))
        }
        fn object(&mut self, entries: Vec<(String, DaemonValue)>) -> Result<DaemonValue> {
            Ok(DaemonValue::Object(entries.into_iter().collect()))
        }
    }

    fn sink_value(payload: &[u8]) -> Result<DaemonValue> {
        decode(payload, &mut ValueSink::default())
    }

    #[test]
    fn reads_what_the_serde_reader_reads() {
        let value: DaemonValue = serde_json::from_str(
            r#"{"nodes":{"app":{"name":"app","root":"apps/app"}},"list":[1,-2,1.5,null,true,"x"],"name":"app"}"#,
        )
        .unwrap();
        let json = serde_json::to_vec(&value).unwrap();
        let packed = encode(&value).unwrap();

        assert_eq!(sink_value(&json).unwrap(), value);
        assert_eq!(sink_value(&packed).unwrap(), value);
        assert_eq!(deserialize::<DaemonValue>(&packed, None).unwrap(), value);
    }

    #[test]
    fn hands_references_and_bigints_to_the_sink() {
        // {"name": -5n, "list": [ref 0, ref 1]}, its first key read as "name".
        let mut payload = vec![
            MESSAGE_PACK_MARKER,
            0x82,
            0xa4,
            b'n',
            b'a',
            b'm',
            b'e',
            0xc7,
            9,
            0x01,
            1,
        ];
        payload.extend_from_slice(&5u64.to_le_bytes());
        payload.extend_from_slice(&[
            0xa4, b'l', b'i', b's', b't', 0x92, 0xd4, 0x02, 0x00, 0xd4, 0x02, 0x01,
        ]);
        let expected = DaemonValue::Object(IndexMap::from([
            (
                "name".into(),
                DaemonValue::BigInt {
                    negative: true,
                    words: vec![5],
                },
            ),
            (
                "list".into(),
                DaemonValue::Array(vec![
                    DaemonValue::String("name".into()),
                    DaemonValue::String("list".into()),
                ]),
            ),
        ]));
        assert_eq!(sink_value(&payload).unwrap(), expected);
        assert_eq!(
            deserialize::<DaemonValue>(&payload, None).unwrap(),
            expected
        );
    }

    #[test]
    fn refuses_malformed_payloads() {
        for payload in [
            &[MESSAGE_PACK_MARKER, 0x92, 0x01][..],
            &[MESSAGE_PACK_MARKER, 0xc1],
            &[MESSAGE_PACK_MARKER, 0x81, 0x01, 0x01],
            &[MESSAGE_PACK_MARKER, 0xc0, 0xc0],
            b"{nope",
            &[0xff, 0x0f],
        ] {
            assert!(sink_value(payload).is_err(), "{payload:02x?}");
        }
    }
}
