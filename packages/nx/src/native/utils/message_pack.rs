//! MessagePack, the binary format socket messages fall back to under
//! `NX_NATIVE_EXPERIMENT`. A payload begins with `MESSAGE_PACK_MARKER`, a byte
//! MessagePack never uses and JSON and v8 never begin with, so a receiver tells
//! the formats apart by the first byte.
//!
//! Values convert with `JSON.stringify`'s rules, except that a BigInt survives
//! as extension type `BIGINT_EXTENSION`: a sign byte, then its 64-bit words,
//! little-endian.

use napi::bindgen_prelude::*;
use napi::{check_status, sys};
use rmpv::Value as Mp;
use std::ptr;

pub const MESSAGE_PACK_MARKER: u8 = 0xC1;
pub const BIGINT_EXTENSION: i8 = 1;
/// Deeper than any message Nx sends, shallow enough to refuse a cycle before
/// the stack runs out.
const MAX_DEPTH: usize = 512;
/// Integers up to this magnitude encode as integers; larger ones as floats,
/// as `JSON.parse` would read them.
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

/// A JS value read with `JSON.stringify`'s rules.
pub struct Encodable(pub Mp);

/// A MessagePack value written as JS with `JSON.parse`'s rules.
pub struct Decoded(pub Mp);

#[napi(ts_return_type = "Buffer")]
pub fn encode_message_pack(#[napi(ts_arg_type = "unknown")] value: Encodable) -> Result<Buffer> {
    let mut out = vec![MESSAGE_PACK_MARKER];
    rmpv::encode::write_value(&mut out, &value.0)
        .map_err(|e| Error::from_reason(format!("MessagePack encoding failed: {e}")))?;
    Ok(out.into())
}

#[napi(ts_return_type = "unknown")]
pub fn decode_message_pack(payload: &[u8]) -> Result<Decoded> {
    decode(payload).map(Decoded)
}

/// Reads a marked payload.
pub fn decode(payload: &[u8]) -> Result<Mp> {
    match payload.split_first() {
        Some((&MESSAGE_PACK_MARKER, mut rest)) => rmpv::decode::read_value(&mut rest)
            .map_err(|e| Error::from_reason(format!("MessagePack decoding failed: {e}"))),
        _ => Err(Error::from_reason(
            "Not a MessagePack payload: it does not begin with the MessagePack marker",
        )),
    }
}

/// Writes `value` as a marked payload.
pub fn encode(value: &Mp) -> std::io::Result<Vec<u8>> {
    let mut out = vec![MESSAGE_PACK_MARKER];
    rmpv::encode::write_value(&mut out, value)?;
    Ok(out)
}

pub fn is_message_pack(payload: &[u8]) -> bool {
    payload.first() == Some(&MESSAGE_PACK_MARKER)
}

impl FromNapiValue for Encodable {
    unsafe fn from_napi_value(env: sys::napi_env, value: sys::napi_value) -> Result<Self> {
        Ok(Self(unsafe { read(env, value, 0) }?.unwrap_or(Mp::Nil)))
    }
}

impl TypeName for Encodable {
    fn type_name() -> &'static str {
        "unknown"
    }

    fn value_type() -> ValueType {
        ValueType::Unknown
    }
}

impl ValidateNapiValue for Encodable {}

impl ToNapiValue for Decoded {
    unsafe fn to_napi_value(env: sys::napi_env, value: Self) -> Result<sys::napi_value> {
        unsafe { write(env, &value.0) }
    }
}

impl TypeName for Decoded {
    fn type_name() -> &'static str {
        "unknown"
    }

    fn value_type() -> ValueType {
        ValueType::Unknown
    }
}

unsafe fn type_of(env: sys::napi_env, value: sys::napi_value) -> Result<sys::napi_valuetype> {
    let mut kind = 0;
    check_status!(unsafe { sys::napi_typeof(env, value, &mut kind) })?;
    Ok(kind)
}

/// `None` is a value `JSON.stringify` leaves out of an object.
unsafe fn read(env: sys::napi_env, value: sys::napi_value, depth: usize) -> Result<Option<Mp>> {
    if depth > MAX_DEPTH {
        return Err(Error::from_reason(format!(
            "Cannot encode a value nested deeper than {MAX_DEPTH} levels; it may be circular"
        )));
    }
    let mut value = value;
    if unsafe { type_of(env, value) }? == sys::ValueType::napi_object {
        value = unsafe { call_to_json(env, value) }?;
    }
    match unsafe { type_of(env, value) }? {
        sys::ValueType::napi_null => Ok(Some(Mp::Nil)),
        sys::ValueType::napi_boolean => Ok(Some(Mp::Boolean(unsafe {
            bool::from_napi_value(env, value)
        }?))),
        sys::ValueType::napi_number => {
            let number = unsafe { f64::from_napi_value(env, value) }?;
            Ok(Some(if !number.is_finite() {
                Mp::Nil
            } else if number.fract() == 0.0 && number.abs() <= MAX_SAFE_INTEGER {
                Mp::from(number as i64)
            } else {
                Mp::F64(number)
            }))
        }
        sys::ValueType::napi_string => Ok(Some(Mp::from(unsafe {
            String::from_napi_value(env, value)
        }?))),
        sys::ValueType::napi_bigint => {
            let BigInt { sign_bit, words } = unsafe { BigInt::from_napi_value(env, value) }?;
            let mut bytes = Vec::with_capacity(1 + words.len() * 8);
            bytes.push(u8::from(sign_bit));
            for word in words {
                bytes.extend_from_slice(&word.to_le_bytes());
            }
            Ok(Some(Mp::Ext(BIGINT_EXTENSION, bytes)))
        }
        sys::ValueType::napi_object => {
            let mut is_array = false;
            check_status!(unsafe { sys::napi_is_array(env, value, &mut is_array) })?;
            if is_array {
                unsafe { read_array(env, value, depth) }.map(Some)
            } else {
                unsafe { read_object(env, value, depth) }.map(Some)
            }
        }
        _ => Ok(None),
    }
}

/// `JSON.stringify` replaces an object with what its `toJSON` returns.
unsafe fn call_to_json(env: sys::napi_env, value: sys::napi_value) -> Result<sys::napi_value> {
    let mut to_json = ptr::null_mut();
    check_status!(unsafe {
        sys::napi_get_named_property(env, value, c"toJSON".as_ptr(), &mut to_json)
    })?;
    if unsafe { type_of(env, to_json) }? != sys::ValueType::napi_function {
        return Ok(value);
    }
    let key = unsafe { String::to_napi_value(env, String::new()) }?;
    let mut result = ptr::null_mut();
    check_status!(unsafe { sys::napi_call_function(env, value, to_json, 1, &key, &mut result) })?;
    Ok(result)
}

unsafe fn read_array(env: sys::napi_env, array: sys::napi_value, depth: usize) -> Result<Mp> {
    let mut length = 0;
    check_status!(unsafe { sys::napi_get_array_length(env, array, &mut length) })?;
    let mut items = Vec::with_capacity(length as usize);
    for index in 0..length {
        let mut item = ptr::null_mut();
        check_status!(unsafe { sys::napi_get_element(env, array, index, &mut item) })?;
        items.push(unsafe { read(env, item, depth + 1) }?.unwrap_or(Mp::Nil));
    }
    Ok(Mp::Array(items))
}

unsafe fn read_object(env: sys::napi_env, object: sys::napi_value, depth: usize) -> Result<Mp> {
    let mut keys = ptr::null_mut();
    check_status!(unsafe {
        sys::napi_get_all_property_names(
            env,
            object,
            sys::KeyCollectionMode::own_only,
            sys::KeyFilter::enumerable | sys::KeyFilter::skip_symbols,
            sys::KeyConversion::numbers_to_strings,
            &mut keys,
        )
    })?;
    let mut length = 0;
    check_status!(unsafe { sys::napi_get_array_length(env, keys, &mut length) })?;
    let mut entries = Vec::with_capacity(length as usize);
    for index in 0..length {
        let mut key = ptr::null_mut();
        check_status!(unsafe { sys::napi_get_element(env, keys, index, &mut key) })?;
        let mut item = ptr::null_mut();
        check_status!(unsafe { sys::napi_get_property(env, object, key, &mut item) })?;
        if let Some(item) = unsafe { read(env, item, depth + 1) }? {
            entries.push((
                Mp::from(unsafe { String::from_napi_value(env, key) }?),
                item,
            ));
        }
    }
    Ok(Mp::Map(entries))
}

unsafe fn write(env: sys::napi_env, value: &Mp) -> Result<sys::napi_value> {
    match value {
        Mp::Nil => unsafe { Null::to_napi_value(env, Null) },
        Mp::Boolean(b) => unsafe { bool::to_napi_value(env, *b) },
        Mp::Integer(i) => {
            let number = i
                .as_i64()
                .map(|i| i as f64)
                .or_else(|| i.as_u64().map(|u| u as f64))
                .unwrap_or_default();
            unsafe { f64::to_napi_value(env, number) }
        }
        Mp::F32(f) => unsafe { f64::to_napi_value(env, f64::from(*f)) },
        Mp::F64(f) => unsafe { f64::to_napi_value(env, *f) },
        Mp::String(s) => match s.as_str() {
            Some(s) => unsafe { <&str>::to_napi_value(env, s) },
            None => Err(Error::from_reason("MessagePack string is not valid UTF-8")),
        },
        Mp::Binary(bytes) => unsafe { Buffer::to_napi_value(env, bytes.clone().into()) },
        Mp::Array(items) => {
            let mut array = ptr::null_mut();
            check_status!(unsafe {
                sys::napi_create_array_with_length(env, items.len(), &mut array)
            })?;
            for (index, item) in items.iter().enumerate() {
                let item = unsafe { write(env, item) }?;
                check_status!(unsafe { sys::napi_set_element(env, array, index as u32, item) })?;
            }
            Ok(array)
        }
        Mp::Map(entries) => {
            let mut object = ptr::null_mut();
            check_status!(unsafe { sys::napi_create_object(env, &mut object) })?;
            for (key, item) in entries {
                let key = match key.as_str() {
                    Some(key) => key.to_string(),
                    None => key.to_string(),
                };
                let key = unsafe { String::to_napi_value(env, key) }?;
                let item = unsafe { write(env, item) }?;
                check_status!(unsafe { sys::napi_set_property(env, object, key, item) })?;
            }
            Ok(object)
        }
        Mp::Ext(BIGINT_EXTENSION, bytes) => {
            let Some((&sign, words)) = bytes.split_first() else {
                return Err(Error::from_reason(
                    "Malformed BigInt in MessagePack payload",
                ));
            };
            if words.len() % 8 != 0 {
                return Err(Error::from_reason(
                    "Malformed BigInt in MessagePack payload",
                ));
            }
            let words = words
                .chunks_exact(8)
                .map(|chunk| u64::from_le_bytes(chunk.try_into().unwrap()))
                .collect();
            unsafe {
                BigInt::to_napi_value(
                    env,
                    BigInt {
                        sign_bit: sign != 0,
                        words,
                    },
                )
            }
        }
        Mp::Ext(kind, _) => Err(Error::from_reason(format!(
            "Unknown MessagePack extension type {kind}"
        ))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips_a_marked_payload() {
        let value = Mp::Map(vec![(Mp::from("a"), Mp::from(1))]);
        assert_eq!(decode(&encode(&value).unwrap()).unwrap(), value);
    }

    #[test]
    fn refuses_a_payload_without_the_marker() {
        assert!(decode(br#"{"a":1}"#).is_err());
        assert!(decode(&[]).is_err());
    }

    #[test]
    fn the_marker_starts_no_json_or_v8_payload() {
        assert!(!b" \t\r\n{[\"-0123456789tfn".contains(&MESSAGE_PACK_MARKER));
        assert_ne!(MESSAGE_PACK_MARKER, 0xff);
    }
}
