//! Reads and writes the MessagePack that socket messages use under
//! `NX_NATIVE_EXPERIMENT`; the format is defined by
//! `packages/nx/src/utils/message-pack.ts`.
//!
//! A payload begins with `MESSAGE_PACK_MARKER`. Every string literal takes the
//! next index, and extension `STRING_REF_EXTENSION` repeats an earlier string
//! by that index. Extension `BIGINT_EXTENSION` holds a BigInt as a sign byte
//! and little-endian 64-bit words. Writing never emits references; a reader
//! accepts plain MessagePack.

use indexmap::IndexMap;
use rmpv::Value;
use serde::de::DeserializeOwned;
use std::io;

use super::value::{DaemonValue, bigint_bytes, bigint_from_bytes};

pub const MESSAGE_PACK_MARKER: u8 = 0xC1;
const BIGINT_EXTENSION: i8 = 1;
const STRING_REF_EXTENSION: i8 = 2;

fn invalid(message: impl Into<String>) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message.into())
}

/// Reads a marked payload, resolving string references and BigInts. A
/// reference copies its string, so `max_expanded` caps the bytes references
/// may add. `None` leaves them uncapped, as `NX_MAX_MESSAGE_SIZE=0` does.
pub fn decode(payload: &[u8], max_expanded: Option<u64>) -> io::Result<DaemonValue> {
    let Some((&MESSAGE_PACK_MARKER, mut rest)) = payload.split_first() else {
        return Err(invalid(
            "Not a MessagePack payload: it does not begin with the MessagePack marker",
        ));
    };
    let mut value = rmpv::decode::read_value(&mut rest).map_err(io::Error::other)?;
    if !rest.is_empty() {
        return Err(invalid(format!(
            "MessagePack payload has {} bytes after its value",
            rest.len()
        )));
    }
    let mut budget = max_expanded.unwrap_or(u64::MAX);
    resolve(&mut value, &mut Vec::new(), &mut budget)?;
    to_daemon_value(value)
}

/// Reads a marked payload into `T`.
pub fn deserialize<T: DeserializeOwned>(
    payload: &[u8],
    max_expanded: Option<u64>,
) -> io::Result<T> {
    decode(payload, max_expanded)?
        .deserialize_into()
        .map_err(|e| invalid(e.to_string()))
}

/// Writes `value` as a marked payload.
pub fn encode(value: &DaemonValue) -> io::Result<Vec<u8>> {
    let mut out = vec![MESSAGE_PACK_MARKER];
    rmpv::encode::write_value(&mut out, &to_message_pack(value))?;
    Ok(out)
}

/// As the JS encoder writes it: integers that a number holds exactly as
/// integers, other numbers as doubles.
fn to_message_pack(value: &DaemonValue) -> Value {
    match value {
        DaemonValue::Null => Value::Nil,
        DaemonValue::Bool(b) => Value::Boolean(*b),
        DaemonValue::Number(n) if n.fract() == 0.0 && n.abs() < 9_007_199_254_740_992.0 => {
            Value::from(*n as i64)
        }
        DaemonValue::Number(n) => Value::F64(*n),
        DaemonValue::BigInt { negative, words } => {
            Value::Ext(BIGINT_EXTENSION, bigint_bytes(*negative, words))
        }
        DaemonValue::String(s) => Value::from(s.as_str()),
        DaemonValue::Array(items) => Value::Array(items.iter().map(to_message_pack).collect()),
        DaemonValue::Object(entries) => Value::Map(
            entries
                .iter()
                .map(|(key, value)| (Value::from(key.as_str()), to_message_pack(value)))
                .collect(),
        ),
    }
}

/// As the JS decoder reads it: every integer and float as a number.
fn to_daemon_value(value: Value) -> io::Result<DaemonValue> {
    Ok(match value {
        Value::Nil => DaemonValue::Null,
        Value::Boolean(b) => DaemonValue::Bool(b),
        Value::Integer(n) => DaemonValue::Number(
            n.as_f64()
                .ok_or_else(|| invalid("MessagePack integer out of range"))?,
        ),
        Value::F32(n) => DaemonValue::Number(n.into()),
        Value::F64(n) => DaemonValue::Number(n),
        Value::String(s) => DaemonValue::String(
            s.into_str()
                .ok_or_else(|| invalid("MessagePack string is not valid UTF-8"))?,
        ),
        Value::Binary(bytes) => DaemonValue::Array(
            bytes
                .into_iter()
                .map(|b| DaemonValue::Number(b.into()))
                .collect(),
        ),
        Value::Array(items) => DaemonValue::Array(
            items
                .into_iter()
                .map(to_daemon_value)
                .collect::<io::Result<_>>()?,
        ),
        Value::Map(entries) => {
            let mut object = IndexMap::with_capacity(entries.len());
            for (key, value) in entries {
                let key = match key {
                    Value::String(s) => s
                        .into_str()
                        .ok_or_else(|| invalid("MessagePack string is not valid UTF-8"))?,
                    other => other.to_string(),
                };
                object.insert(key, to_daemon_value(value)?);
            }
            DaemonValue::Object(object)
        }
        Value::Ext(BIGINT_EXTENSION, bytes) => bigint_from_bytes(&bytes)
            .ok_or_else(|| invalid("Malformed BigInt in MessagePack payload"))?,
        Value::Ext(kind, _) => {
            return Err(invalid(format!(
                "Unknown MessagePack extension type {kind}"
            )));
        }
    })
}

/// A top-level field of a map payload, read without decoding the rest.
#[derive(Debug, PartialEq)]
pub enum Field {
    /// The payload is not a map, or the map has no such key.
    Missing,
    /// Present but falsy as JS reads it: nil, false, 0, NaN or "".
    Falsy,
    /// A non-empty string.
    String(String),
    /// Any other truthy value.
    Truthy,
}

/// Finds a top-level field by skipping over every other value, so probing a
/// project graph response does not build it.
pub fn top_level_field(payload: &[u8], name: &str) -> io::Result<Field> {
    let Some((&MESSAGE_PACK_MARKER, rest)) = payload.split_first() else {
        return Err(invalid(
            "Not a MessagePack payload: it does not begin with the MessagePack marker",
        ));
    };
    let mut scanner = Scanner {
        bytes: rest,
        pos: 0,
        literals: Vec::new(),
    };
    let Some(entries) = scanner.map_len()? else {
        return Ok(Field::Missing);
    };
    for _ in 0..entries {
        if scanner.key()? == name.as_bytes() {
            return scanner.field();
        }
        scanner.skip_value()?;
    }
    Ok(Field::Missing)
}

/// Walks a payload, remembering where each string literal sits so a
/// reference can be resolved without copying.
struct Scanner<'a> {
    bytes: &'a [u8],
    pos: usize,
    literals: Vec<(usize, usize)>,
}

impl<'a> Scanner<'a> {
    fn take(&mut self, n: usize) -> io::Result<&'a [u8]> {
        let end = self
            .pos
            .checked_add(n)
            .filter(|end| *end <= self.bytes.len())
            .ok_or_else(|| invalid("MessagePack payload ended early"))?;
        let bytes = &self.bytes[self.pos..end];
        self.pos = end;
        Ok(bytes)
    }

    fn byte(&mut self) -> io::Result<u8> {
        Ok(self.take(1)?[0])
    }

    fn uint(&mut self, n: usize) -> io::Result<usize> {
        Ok(self
            .take(n)?
            .iter()
            .fold(0usize, |acc, b| (acc << 8) | usize::from(*b)))
    }

    fn map_len(&mut self) -> io::Result<Option<usize>> {
        match self.byte()? {
            b @ 0x80..=0x8f => Ok(Some(usize::from(b & 0x0f))),
            0xde => Ok(Some(self.uint(2)?)),
            0xdf => Ok(Some(self.uint(4)?)),
            _ => Ok(None),
        }
    }

    fn literal(&mut self, len: usize) -> io::Result<&'a [u8]> {
        let start = self.pos;
        let bytes = self.take(len)?;
        self.literals.push((start, len));
        Ok(bytes)
    }

    fn reference(&mut self, len: usize) -> io::Result<&'a [u8]> {
        let index = self.uint(len)?;
        let &(start, len) = self.literals.get(index).ok_or_else(|| {
            invalid("MessagePack string reference points past the strings read so far")
        })?;
        Ok(&self.bytes[start..start + len])
    }

    /// A string at the cursor, literal or reference; `None` for anything else,
    /// which is left unread.
    fn string(&mut self) -> io::Result<Option<&'a [u8]>> {
        let at = self.pos;
        let len = match self.byte()? {
            b @ 0xa0..=0xbf => return self.literal(usize::from(b & 0x1f)).map(Some),
            0xd9 => {
                return {
                    let n = self.uint(1)?;
                    self.literal(n).map(Some)
                };
            }
            0xda => {
                return {
                    let n = self.uint(2)?;
                    self.literal(n).map(Some)
                };
            }
            0xdb => {
                return {
                    let n = self.uint(4)?;
                    self.literal(n).map(Some)
                };
            }
            0xd4 => 1,
            0xd5 => 2,
            0xd6 => 4,
            _ => 0,
        };
        if len > 0 && self.take(1)?[0] as i8 == STRING_REF_EXTENSION {
            return self.reference(len).map(Some);
        }
        self.pos = at;
        Ok(None)
    }

    fn key(&mut self) -> io::Result<&'a [u8]> {
        self.string()?
            .ok_or_else(|| invalid("MessagePack map keys must be strings"))
    }

    fn field(&mut self) -> io::Result<Field> {
        if let Some(s) = self.string()? {
            return Ok(if s.is_empty() {
                Field::Falsy
            } else {
                Field::String(String::from_utf8_lossy(s).into_owned())
            });
        }
        let falsy = match self.byte()? {
            0xc0 | 0xc2 | 0x00 => true,
            0xcc..=0xd3 => {
                let width = 1usize << (self.bytes[self.pos - 1] & 0x03);
                self.take(width)?.iter().all(|b| *b == 0)
            }
            0xca => {
                let f = f32::from_be_bytes(self.take(4)?.try_into().unwrap_or_default());
                f == 0.0 || f.is_nan()
            }
            0xcb => {
                let f = f64::from_be_bytes(self.take(8)?.try_into().unwrap_or_default());
                f == 0.0 || f.is_nan()
            }
            0xc7 => {
                let n = self.uint(1)?;
                let ext = self.take(
                    n.checked_add(1)
                        .ok_or_else(|| invalid("MessagePack length overflows"))?,
                )?;
                // 0n: the sign byte, then words that are all zero.
                ext[0] as i8 == BIGINT_EXTENSION
                    && ext.len() > 2
                    && ext[2..].iter().all(|b| *b == 0)
            }
            _ => false,
        };
        Ok(if falsy { Field::Falsy } else { Field::Truthy })
    }

    /// Skips one value, nested values included, without allocating.
    fn skip_value(&mut self) -> io::Result<()> {
        let mut remaining: u64 = 1;
        while remaining > 0 {
            remaining -= 1;
            let b = self.byte()?;
            let children = match b {
                0x00..=0x7f | 0xe0..=0xff | 0xc0 | 0xc2 | 0xc3 => 0,
                0x80..=0x8f => 2 * u64::from(b & 0x0f),
                0x90..=0x9f => u64::from(b & 0x0f),
                0xa0..=0xbf => {
                    self.literal(usize::from(b & 0x1f))?;
                    0
                }
                0xd9..=0xdb => {
                    let n = self.uint(1 << (b - 0xd9))?;
                    self.literal(n)?;
                    0
                }
                0xc4..=0xc6 => {
                    let n = self.uint(1 << (b - 0xc4))?;
                    self.take(n)?;
                    0
                }
                0xc7..=0xc9 => {
                    let n = self.uint(1 << (b - 0xc7))?;
                    self.take(
                        n.checked_add(1)
                            .ok_or_else(|| invalid("MessagePack length overflows"))?,
                    )?;
                    0
                }
                0xd4..=0xd8 => {
                    self.take(1 + (1 << (b - 0xd4)))?;
                    0
                }
                0xca => {
                    self.take(4)?;
                    0
                }
                0xcb => {
                    self.take(8)?;
                    0
                }
                0xcc..=0xcf => {
                    self.take(1 << (b - 0xcc))?;
                    0
                }
                0xd0..=0xd3 => {
                    self.take(1 << (b - 0xd0))?;
                    0
                }
                0xdc => self.uint(2)? as u64,
                0xdd => self.uint(4)? as u64,
                0xde => 2 * self.uint(2)? as u64,
                0xdf => 2 * self.uint(4)? as u64,
                _ => return Err(invalid(format!("Invalid MessagePack byte 0x{b:02x}"))),
            };
            remaining += children;
        }
        Ok(())
    }
}

/// Replaces references and BigInts in the order the encoder wrote them: a
/// map's key before its value, and items front to back.
fn resolve(value: &mut Value, strings: &mut Vec<String>, budget: &mut u64) -> io::Result<()> {
    match value {
        Value::String(s) => {
            let s = s
                .as_str()
                .ok_or_else(|| invalid("MessagePack string is not valid UTF-8"))?;
            strings.push(s.to_string());
        }
        Value::Array(items) => {
            for item in items {
                resolve(item, strings, budget)?;
            }
        }
        Value::Map(entries) => {
            for (key, item) in entries {
                resolve(key, strings, budget)?;
                resolve(item, strings, budget)?;
            }
        }
        Value::Ext(STRING_REF_EXTENSION, bytes) => {
            let index = match bytes.as_slice() {
                [a] => usize::from(*a),
                [a, b] => usize::from(u16::from_be_bytes([*a, *b])),
                [a, b, c, d] => u32::from_be_bytes([*a, *b, *c, *d]) as usize,
                _ => return Err(invalid("Malformed string reference in MessagePack payload")),
            };
            let s = strings.get(index).ok_or_else(|| {
                invalid(format!(
                    "MessagePack string reference {index} points past the {} strings read so far",
                    strings.len()
                ))
            })?;
            *budget = budget.checked_sub(s.len() as u64).ok_or_else(|| {
                invalid("MessagePack string references expand past the maximum message size")
            })?;
            *value = Value::from(s.as_str());
        }
        Value::Ext(BIGINT_EXTENSION, _) => {}
        Value::Ext(kind, _) => {
            return Err(invalid(format!(
                "Unknown MessagePack extension type {kind}"
            )));
        }
        _ => {}
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn marked(bytes: &[u8]) -> Vec<u8> {
        let mut out = vec![MESSAGE_PACK_MARKER];
        out.extend_from_slice(bytes);
        out
    }

    #[test]
    fn round_trips_a_marked_payload() {
        let value: DaemonValue =
            serde_json::from_str(r#"{"a":1,"b":[1.5,null,"x",true]}"#).unwrap();
        let bigint = DaemonValue::BigInt {
            negative: true,
            words: vec![u64::MAX, 1],
        };
        let value = DaemonValue::Array(vec![value, bigint]);
        assert_eq!(decode(&encode(&value).unwrap(), None).unwrap(), value);
    }

    #[test]
    fn resolves_string_references_in_encoding_order() {
        // {"name": "a", "list": ["name", "a"]}, writing each repeat as a reference.
        let payload = marked(&[
            0x82, 0xa4, b'n', b'a', b'm', b'e', 0xa1, b'a', 0xa4, b'l', b'i', b's', b't', 0x92,
            0xd4, 0x02, 0x00, 0xd5, 0x02, 0x00, 0x01,
        ]);
        let value: serde_json::Value = deserialize(&payload, None).unwrap();
        assert_eq!(
            value,
            serde_json::json!({ "name": "a", "list": ["name", "a"] })
        );
    }

    /// Bytes `encodeMessagePack` in `utils/message-pack.ts` writes for the value
    /// `reads_what_the_js_encoder_writes` expects. `message-pack.spec.ts` pins
    /// the same bytes, so a change to either side fails a test.
    fn js_payload() -> Vec<u8> {
        let hex = [
            "c186a56e6f64657382a361707082a46e616d65d40201a4726f6f74a861707073",
            "2f617070a36c696282d40202d40205d40203d40204a46465707392d40201d402",
            "05aa636f6d70757465644174cf0000010000000000a5726174696fcb3fe00000",
            "00000000a473697a65c70901000700000000000000a56c6162656ca5636166c3",
            "a9",
        ]
        .concat();
        (0..hex.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&hex[i..i + 2], 16).unwrap())
            .collect()
    }

    #[test]
    fn reads_what_the_js_encoder_writes() {
        let payload = js_payload();

        let value = decode(&payload, None).unwrap();
        let expected: DaemonValue = serde_json::from_value(serde_json::json!({
            "nodes": {
                "app": { "name": "app", "root": "apps/app" },
                "lib": { "name": "lib", "root": "apps/app" },
            },
            "deps": ["app", "lib"],
            "computedAt": 1u64 << 40,
            "ratio": 0.5,
            "size": null,
            "label": "café",
        }))
        .unwrap();
        let DaemonValue::Object(mut expected) = expected else {
            unreachable!()
        };
        expected.insert(
            "size".into(),
            DaemonValue::BigInt {
                negative: false,
                words: vec![7],
            },
        );
        assert_eq!(value, DaemonValue::Object(expected));
    }

    #[test]
    fn finds_a_top_level_field_without_decoding_the_rest() {
        let payload = js_payload();
        // Skips nested maps, references, a uint64, a float and a BigInt first.
        assert_eq!(
            top_level_field(&payload, "label").unwrap(),
            Field::String("café".into())
        );
        assert_eq!(top_level_field(&payload, "nodes").unwrap(), Field::Truthy);
        assert_eq!(
            top_level_field(&payload, "missing").unwrap(),
            Field::Missing
        );
        assert_eq!(
            top_level_field(
                &encode(&DaemonValue::Array(vec![DaemonValue::Number(1.0)])).unwrap(),
                "x"
            )
            .unwrap(),
            Field::Missing
        );
    }

    #[test]
    fn reads_a_top_level_field_whose_key_is_a_reference() {
        // {"type": "type"} written as ["type", {ref 0: "x"}] cannot express a
        // repeated key, so repeat the value as the later key instead.
        let payload = marked(&[
            0x82, 0xa1, b'a', 0xa4, b't', b'y', b'p', b'e', 0xd4, 0x02, 0x01, 0xa1, b'x',
        ]);
        assert_eq!(
            top_level_field(&payload, "type").unwrap(),
            Field::String("x".into())
        );
    }

    #[test]
    fn reads_falsy_fields_as_js_does() {
        let mut zero_bigint = vec![0xc7, 9, 0x01, 0];
        zero_bigint.extend_from_slice(&0u64.to_le_bytes());
        for value in [
            vec![0xc0],
            vec![0xc2],
            vec![0x00],
            vec![0xcd, 0, 0],
            vec![0xcb, 0, 0, 0, 0, 0, 0, 0, 0],
            vec![0xa0],
            zero_bigint,
        ] {
            let mut payload = vec![0x81, 0xa1, b'e'];
            payload.extend_from_slice(&value);
            assert_eq!(
                top_level_field(&marked(&payload), "e").unwrap(),
                Field::Falsy,
                "{value:02x?}"
            );
        }
        for value in [vec![0x01], vec![0xff], vec![0x80], vec![0x90], vec![0xc3]] {
            let mut payload = vec![0x81, 0xa1, b'e'];
            payload.extend_from_slice(&value);
            assert_eq!(
                top_level_field(&marked(&payload), "e").unwrap(),
                Field::Truthy,
                "{value:02x?}"
            );
        }
    }

    #[test]
    fn caps_how_far_references_expand() {
        // ["abcdef", ref 0, ref 0]: two references add 12 bytes.
        let payload = marked(&[
            0x93, 0xa6, b'a', b'b', b'c', b'd', b'e', b'f', 0xd4, 0x02, 0x00, 0xd4, 0x02, 0x00,
        ]);
        assert!(decode(&payload, Some(12)).is_ok());
        assert!(decode(&payload, Some(11)).is_err());
        assert!(decode(&payload, None).is_ok());
    }

    #[test]
    fn reads_a_bigint_of_any_width() {
        let mut negative = vec![0xc7, 9, 0x01, 1];
        negative.extend_from_slice(&5u64.to_le_bytes());
        assert_eq!(
            decode(&marked(&negative), None).unwrap(),
            DaemonValue::BigInt {
                negative: true,
                words: vec![5]
            }
        );

        let mut wide = vec![0xc7, 17, 0x01, 0];
        wide.extend_from_slice(&1u64.to_le_bytes());
        wide.extend_from_slice(&1u64.to_le_bytes());
        assert_eq!(
            decode(&marked(&wide), None).unwrap(),
            DaemonValue::BigInt {
                negative: false,
                words: vec![1, 1]
            }
        );
    }

    #[test]
    fn refuses_malformed_payloads() {
        assert!(decode(br#"{"a":1}"#, None).is_err());
        assert!(decode(&[], None).is_err());
        assert!(
            decode(&marked(&[0xc0, 0xc0]), None).is_err(),
            "trailing bytes"
        );
        assert!(
            decode(&marked(&[0xd4, 0x02, 0x00]), None).is_err(),
            "reference past the strings read"
        );
        assert!(
            decode(&marked(&[0xd4, 0x09, 0x00]), None).is_err(),
            "unknown extension"
        );
    }

    #[test]
    fn the_marker_starts_no_json_or_v8_payload() {
        assert!(!b" \t\r\n{[\"-0123456789tfn".contains(&MESSAGE_PACK_MARKER));
        assert_ne!(MESSAGE_PACK_MARKER, 0xff);
    }
}
