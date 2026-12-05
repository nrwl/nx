//! Reads and writes the MessagePack that socket messages use under
//! `NX_NATIVE_EXPERIMENT`; the format is defined by
//! `packages/nx/src/utils/message-pack.ts`.
//!
//! A payload begins with `MESSAGE_PACK_MARKER`. Every string literal takes the
//! next index, and extension `STRING_REF_EXTENSION` repeats an earlier string
//! by that index. Extension `BIGINT_EXTENSION` holds a BigInt as a sign byte
//! and little-endian 64-bit words. Writing never emits references; a reader
//! accepts plain MessagePack.

use rmpv::Value;
use serde::de::DeserializeOwned;
use std::io;

pub const MESSAGE_PACK_MARKER: u8 = 0xC1;
const BIGINT_EXTENSION: i8 = 1;
const STRING_REF_EXTENSION: i8 = 2;

fn invalid(message: impl Into<String>) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message.into())
}

/// Reads a marked payload, resolving string references and BigInts.
pub fn decode(payload: &[u8]) -> io::Result<Value> {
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
    resolve(&mut value, &mut Vec::new())?;
    Ok(value)
}

/// Reads a marked payload into `T`.
pub fn deserialize<T: DeserializeOwned>(payload: &[u8]) -> io::Result<T> {
    rmpv::ext::from_value(decode(payload)?).map_err(|e| invalid(e.to_string()))
}

/// Writes `value` as a marked payload.
pub fn encode(value: &Value) -> io::Result<Vec<u8>> {
    let mut out = vec![MESSAGE_PACK_MARKER];
    rmpv::encode::write_value(&mut out, value)?;
    Ok(out)
}

/// Replaces references and BigInts in the order the encoder wrote them: a
/// map's key before its value, and items front to back.
fn resolve(value: &mut Value, strings: &mut Vec<String>) -> io::Result<()> {
    match value {
        Value::String(s) => {
            let s = s
                .as_str()
                .ok_or_else(|| invalid("MessagePack string is not valid UTF-8"))?;
            strings.push(s.to_string());
        }
        Value::Array(items) => {
            for item in items {
                resolve(item, strings)?;
            }
        }
        Value::Map(entries) => {
            for (key, item) in entries {
                resolve(key, strings)?;
                resolve(item, strings)?;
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
            *value = Value::from(s.as_str());
        }
        Value::Ext(BIGINT_EXTENSION, bytes) => *value = bigint(bytes)?,
        Value::Ext(kind, _) => {
            return Err(invalid(format!(
                "Unknown MessagePack extension type {kind}"
            )));
        }
        _ => {}
    }
    Ok(())
}

/// A BigInt as an integer. Rust readers have no wider type, so a BigInt
/// outside 64 bits is refused.
fn bigint(bytes: &[u8]) -> io::Result<Value> {
    let malformed = || invalid("Malformed BigInt in MessagePack payload");
    let (&sign, words) = bytes.split_first().ok_or_else(malformed)?;
    if words.is_empty() || words.len() % 8 != 0 {
        return Err(malformed());
    }
    let (low, high) = words.split_at(8);
    if high.iter().any(|b| *b != 0) {
        return Err(invalid(
            "BigInt in MessagePack payload does not fit in 64 bits",
        ));
    }
    let magnitude = u64::from_le_bytes(low.try_into().map_err(|_| malformed())?);
    if sign == 0 {
        return Ok(Value::from(magnitude));
    }
    match magnitude {
        m if m <= i64::MAX as u64 => Ok(Value::from(-(m as i64))),
        m if m == i64::MAX as u64 + 1 => Ok(Value::from(i64::MIN)),
        _ => Err(invalid(
            "BigInt in MessagePack payload does not fit in 64 bits",
        )),
    }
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
        let value = Value::Map(vec![(Value::from("a"), Value::from(1))]);
        assert_eq!(decode(&encode(&value).unwrap()).unwrap(), value);
    }

    #[test]
    fn resolves_string_references_in_encoding_order() {
        // {"name": "a", "list": ["name", "a"]}, writing each repeat as a reference.
        let payload = marked(&[
            0x82, 0xa4, b'n', b'a', b'm', b'e', 0xa1, b'a', 0xa4, b'l', b'i', b's', b't', 0x92,
            0xd4, 0x02, 0x00, 0xd5, 0x02, 0x00, 0x01,
        ]);
        let value: serde_json::Value = deserialize(&payload).unwrap();
        assert_eq!(
            value,
            serde_json::json!({ "name": "a", "list": ["name", "a"] })
        );
    }

    /// Bytes `encodeMessagePack` in `utils/message-pack.ts` writes for this value;
    /// regenerate them if the JS encoder changes.
    #[test]
    fn reads_what_the_js_encoder_writes() {
        let hex = [
            "c186a56e6f64657382a361707082a46e616d65d40201a4726f6f74a861707073",
            "2f617070a36c696282d40202d40205d40203d40204a46465707392d40201d402",
            "05aa636f6d70757465644174cf0000010000000000a5726174696fcb3fe00000",
            "00000000a473697a65c70901000700000000000000a56c6162656ca5636166c3",
            "a9",
        ]
        .concat();
        let payload: Vec<u8> = (0..hex.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&hex[i..i + 2], 16).unwrap())
            .collect();

        let value: serde_json::Value = deserialize(&payload).unwrap();
        assert_eq!(
            value,
            serde_json::json!({
                "nodes": {
                    "app": { "name": "app", "root": "apps/app" },
                    "lib": { "name": "lib", "root": "apps/app" },
                },
                "deps": ["app", "lib"],
                "computedAt": 1u64 << 40,
                "ratio": 0.5,
                "size": 7,
                "label": "café",
            })
        );
    }

    #[test]
    fn reads_a_bigint_that_fits_in_64_bits() {
        let mut negative = vec![0xc7, 9, 0x01, 1];
        negative.extend_from_slice(&5u64.to_le_bytes());
        assert_eq!(decode(&marked(&negative)).unwrap(), Value::from(-5));

        let mut wide = vec![0xc7, 17, 0x01, 0];
        wide.extend_from_slice(&1u64.to_le_bytes());
        wide.extend_from_slice(&1u64.to_le_bytes());
        assert!(decode(&marked(&wide)).is_err());
    }

    #[test]
    fn refuses_malformed_payloads() {
        assert!(decode(br#"{"a":1}"#).is_err());
        assert!(decode(&[]).is_err());
        assert!(decode(&marked(&[0xc0, 0xc0])).is_err(), "trailing bytes");
        assert!(
            decode(&marked(&[0xd4, 0x02, 0x00])).is_err(),
            "reference past the strings read"
        );
        assert!(
            decode(&marked(&[0xd4, 0x09, 0x00])).is_err(),
            "unknown extension"
        );
    }

    #[test]
    fn the_marker_starts_no_json_or_v8_payload() {
        assert!(!b" \t\r\n{[\"-0123456789tfn".contains(&MESSAGE_PACK_MARKER));
        assert_ne!(MESSAGE_PACK_MARKER, 0xff);
    }
}
