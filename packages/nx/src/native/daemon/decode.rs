//! Reads a JSON or MessagePack payload straight into a `Sink`: JS values for
//! a JS caller, a `DaemonValue` for Rust. Neither goes through an
//! intermediate tree.

use indexmap::IndexMap;
use serde::de::{self, DeserializeSeed, MapAccess, SeqAccess, Visitor};
use std::fmt;

use super::message_pack::MESSAGE_PACK_MARKER;
use super::value::DaemonValue;

pub type Result<T> = std::result::Result<T, String>;

const BIGINT_EXTENSION: i8 = 1;
const STRING_REF_EXTENSION: i8 = 2;

/// Deeper than any message Nx sends, shallow enough to refuse a cycle.
const MAX_DEPTH: usize = 512;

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
            let mut reader = Reader {
                bytes: payload,
                pos: 1,
                depth: 0,
            };
            let value = reader.value(sink)?;
            if reader.pos != payload.len() {
                return Err(format!(
                    "MessagePack payload has {} bytes after its value",
                    payload.len() - reader.pos
                ));
            }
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

struct Reader<'a> {
    bytes: &'a [u8],
    pos: usize,
    depth: usize,
}

impl<'a> Reader<'a> {
    fn take(&mut self, n: usize) -> Result<&'a [u8]> {
        let end = self
            .pos
            .checked_add(n)
            .filter(|end| *end <= self.bytes.len())
            .ok_or("MessagePack payload ended early")?;
        let bytes = &self.bytes[self.pos..end];
        self.pos = end;
        Ok(bytes)
    }

    fn uint(&mut self, n: usize) -> Result<u64> {
        Ok(self
            .take(n)?
            .iter()
            .fold(0u64, |acc, b| (acc << 8) | u64::from(*b)))
    }

    fn str(&mut self, len: usize) -> Result<&'a str> {
        std::str::from_utf8(self.take(len)?)
            .map_err(|_| "MessagePack string is not valid UTF-8".into())
    }

    fn value<S: Sink>(&mut self, sink: &mut S) -> Result<S::Value> {
        let b = self.take(1)?[0];
        match b {
            0x00..=0x7f => sink.number(f64::from(b)),
            0x80..=0x8f => self.map(sink, usize::from(b & 0x0f)),
            0x90..=0x9f => self.array(sink, usize::from(b & 0x0f)),
            0xa0..=0xbf => {
                let s = self.str(usize::from(b & 0x1f))?;
                sink.string(s, true)
            }
            0xc0 => sink.null(),
            0xc2 => sink.bool(false),
            0xc3 => sink.bool(true),
            0xc4..=0xc6 => {
                let len = self.uint(1 << (b - 0xc4))? as usize;
                let bytes = self.take(len)?;
                sink.binary(bytes)
            }
            0xc7..=0xc9 => {
                let len = self.uint(1 << (b - 0xc7))? as usize;
                self.ext(sink, len)
            }
            0xca => sink.number(f64::from(f32::from_be_bytes(
                self.take(4)?.try_into().unwrap(),
            ))),
            0xcb => sink.number(f64::from_be_bytes(self.take(8)?.try_into().unwrap())),
            0xcc..=0xcf => {
                let n = self.uint(1 << (b - 0xcc))?;
                sink.number(n as f64)
            }
            0xd0 => sink.number(f64::from(self.take(1)?[0] as i8)),
            0xd1 => sink.number(f64::from(i16::from_be_bytes(
                self.take(2)?.try_into().unwrap(),
            ))),
            0xd2 => sink.number(f64::from(i32::from_be_bytes(
                self.take(4)?.try_into().unwrap(),
            ))),
            0xd3 => sink.number(i64::from_be_bytes(self.take(8)?.try_into().unwrap()) as f64),
            0xd4..=0xd8 => self.ext(sink, 1 << (b - 0xd4)),
            0xd9..=0xdb => {
                let len = self.uint(1 << (b - 0xd9))? as usize;
                let s = self.str(len)?;
                sink.string(s, true)
            }
            0xdc | 0xdd => {
                let len = self.uint(if b == 0xdc { 2 } else { 4 })? as usize;
                self.array(sink, len)
            }
            0xde | 0xdf => {
                let len = self.uint(if b == 0xde { 2 } else { 4 })? as usize;
                self.map(sink, len)
            }
            0xe0..=0xff => sink.number(f64::from(b as i8)),
            0xc1 => Err("Invalid MessagePack byte 0xc1".into()),
        }
    }

    fn nested(&mut self) -> Result<()> {
        self.depth += 1;
        if self.depth > MAX_DEPTH {
            return Err(format!(
                "MessagePack payload is nested deeper than {MAX_DEPTH} levels"
            ));
        }
        Ok(())
    }

    fn array<S: Sink>(&mut self, sink: &mut S, len: usize) -> Result<S::Value> {
        self.nested()?;
        // Each item takes a byte at least, so a length past what remains is
        // malformed, and is not allocated for.
        let mut items = Vec::with_capacity(len.min(self.bytes.len() - self.pos));
        for _ in 0..len {
            items.push(self.value(sink)?);
        }
        self.depth -= 1;
        sink.array(items)
    }

    fn map<S: Sink>(&mut self, sink: &mut S, len: usize) -> Result<S::Value> {
        self.nested()?;
        let mut entries = Vec::with_capacity(len.min(self.bytes.len() - self.pos));
        for _ in 0..len {
            let key = self.key(sink)?;
            entries.push((key, self.value(sink)?));
        }
        self.depth -= 1;
        sink.object(entries)
    }

    fn key<S: Sink>(&mut self, sink: &mut S) -> Result<S::Key> {
        let b = self.take(1)?[0];
        let len = match b {
            0xa0..=0xbf => usize::from(b & 0x1f),
            0xd9..=0xdb => self.uint(1 << (b - 0xd9))? as usize,
            0xd4..=0xd8 | 0xc7..=0xc9 => {
                let len = if b >= 0xd4 {
                    1 << (b - 0xd4)
                } else {
                    self.uint(1 << (b - 0xc7))? as usize
                };
                let kind = self.take(1)?[0] as i8;
                if kind != STRING_REF_EXTENSION {
                    return Err("A MessagePack map key must be a string".into());
                }
                let index = self.reference_index(len)?;
                return sink.key_reference(index);
            }
            _ => return Err("A MessagePack map key must be a string".into()),
        };
        let s = self.str(len)?;
        sink.key(s, true)
    }

    fn reference_index(&mut self, len: usize) -> Result<usize> {
        match len {
            1 | 2 | 4 => Ok(self.uint(len)? as usize),
            _ => Err("Malformed string reference in MessagePack payload".into()),
        }
    }

    fn ext<S: Sink>(&mut self, sink: &mut S, len: usize) -> Result<S::Value> {
        let kind = self.take(1)?[0] as i8;
        match kind {
            STRING_REF_EXTENSION => {
                let index = self.reference_index(len)?;
                sink.reference(index)
            }
            BIGINT_EXTENSION => {
                let bytes = self.take(len)?;
                let (&sign, words) = bytes
                    .split_first()
                    .filter(|(_, words)| !words.is_empty() && words.len() % 8 == 0)
                    .ok_or("Malformed BigInt in MessagePack payload")?;
                sink.bigint(
                    sign != 0,
                    words
                        .chunks_exact(8)
                        .map(|w| u64::from_le_bytes(w.try_into().unwrap()))
                        .collect(),
                )
            }
            kind => Err(format!("Unknown MessagePack extension type {kind}")),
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

/// Builds a `DaemonValue`, for a Rust caller. A reference copies its string,
/// so `budget` caps the bytes references may add.
pub struct ValueSink {
    literals: Vec<String>,
    budget: u64,
}

impl ValueSink {
    pub fn new(max_expanded: Option<u64>) -> Self {
        Self {
            literals: Vec::new(),
            budget: max_expanded.unwrap_or(u64::MAX),
        }
    }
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
        if literal {
            self.literals.push(s.to_owned());
        }
        Ok(DaemonValue::String(s.to_owned()))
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
        let s = self.literals.get(index).ok_or_else(|| {
            format!(
                "MessagePack string reference {index} points past the {} strings read so far",
                self.literals.len()
            )
        })?;
        self.budget = self
            .budget
            .checked_sub(s.len() as u64)
            .ok_or("MessagePack string references expand past the maximum message size")?;
        Ok(s.clone())
    }
    fn array(&mut self, items: Vec<DaemonValue>) -> Result<DaemonValue> {
        Ok(DaemonValue::Array(items))
    }
    fn object(&mut self, entries: Vec<(String, DaemonValue)>) -> Result<DaemonValue> {
        let mut object = IndexMap::with_capacity(entries.len());
        object.extend(entries);
        Ok(DaemonValue::Object(object))
    }
}

pub fn decode_value(payload: &[u8], max_expanded: Option<u64>) -> Result<DaemonValue> {
    decode(payload, &mut ValueSink::new(max_expanded))
}

/// Checks a payload decodes, without building anything.
pub fn validate(payload: &[u8]) -> Result<()> {
    decode(payload, &mut NoSink::default())
}

#[derive(Default)]
struct NoSink {
    literals: usize,
}

impl Sink for NoSink {
    type Value = ();
    type Key = ();
    fn null(&mut self) -> Result<()> {
        Ok(())
    }
    fn bool(&mut self, _: bool) -> Result<()> {
        Ok(())
    }
    fn number(&mut self, _: f64) -> Result<()> {
        Ok(())
    }
    fn bigint(&mut self, _: bool, _: Vec<u64>) -> Result<()> {
        Ok(())
    }
    fn binary(&mut self, _: &[u8]) -> Result<()> {
        Ok(())
    }
    fn string(&mut self, _: &str, literal: bool) -> Result<()> {
        self.literals += usize::from(literal);
        Ok(())
    }
    fn reference(&mut self, index: usize) -> Result<()> {
        self.key_reference(index)
    }
    fn key(&mut self, _: &str, literal: bool) -> Result<()> {
        self.literals += usize::from(literal);
        Ok(())
    }
    fn key_reference(&mut self, index: usize) -> Result<()> {
        if index < self.literals {
            Ok(())
        } else {
            Err(format!(
                "MessagePack string reference {index} points past the {} strings read so far",
                self.literals
            ))
        }
    }
    fn array(&mut self, _: Vec<()>) -> Result<()> {
        Ok(())
    }
    fn object(&mut self, _: Vec<((), ())>) -> Result<()> {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::native::daemon::message_pack::encode;

    #[test]
    fn reads_json_and_message_pack_into_the_same_value() {
        let value: DaemonValue = serde_json::from_str(
            r#"{"nodes":{"app":{"name":"app","root":"apps/app"}},"list":[1,-2,1.5,null,true,"x"],"name":"app"}"#,
        )
        .unwrap();
        let json = serde_json::to_vec(&value).unwrap();

        assert_eq!(decode_value(&json, None).unwrap(), value);
        assert_eq!(decode_value(&encode(&value).unwrap(), None).unwrap(), value);
    }

    #[test]
    fn resolves_string_references_and_bigints() {
        // {"name": "a", "list": [ref 0, ref 1], "n": -5n}
        let mut payload = vec![
            MESSAGE_PACK_MARKER,
            0x83,
            0xa4,
            b'n',
            b'a',
            b'm',
            b'e',
            0xa1,
            b'a',
            0xa4,
            b'l',
            b'i',
            b's',
            b't',
            0x92,
            0xd4,
            0x02,
            0x00,
            0xd4,
            0x02,
            0x01,
            0xd4,
            0x02,
            0x00,
            0xc7,
            9,
            0x01,
            1,
        ];
        payload.extend_from_slice(&5u64.to_le_bytes());
        // The last key is a reference to "name".
        let value = decode_value(&payload, None).unwrap();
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
                    DaemonValue::String("a".into()),
                ]),
            ),
        ]));
        assert_eq!(value, expected);
        assert!(validate(&payload).is_ok());
    }

    #[test]
    fn refuses_malformed_payloads() {
        for payload in [
            &[MESSAGE_PACK_MARKER, 0x92, 0x01][..],
            &[MESSAGE_PACK_MARKER, 0xd4, 0x02, 0x05],
            &[MESSAGE_PACK_MARKER, 0xc1],
            &[MESSAGE_PACK_MARKER, 0x81, 0x01, 0x01],
            &[MESSAGE_PACK_MARKER, 0xc0, 0xc0],
            b"{nope",
            &[0xff, 0x0f],
        ] {
            assert!(decode_value(payload, None).is_err(), "{payload:02x?}");
            assert!(validate(payload).is_err(), "{payload:02x?}");
        }
    }
}
