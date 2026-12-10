//! A JS value as `JSON.stringify` sees it, plus BigInt. It converts to and
//! from JS directly, so values cross the binding without a serialization
//! format and at any size; napi's own JSON value conversion refuses more than
//! a million values.

use indexmap::IndexMap;
use napi::bindgen_prelude::*;
use napi::sys;
use serde::de::{self, MapAccess, SeqAccess, Visitor};
use serde::ser::{self, SerializeMap, SerializeSeq};
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use std::fmt;
use std::ptr;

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
const MAX_DEPTH: usize = 512;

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

impl TypeName for DaemonValue {
    fn type_name() -> &'static str {
        "DaemonValue"
    }

    fn value_type() -> ValueType {
        ValueType::Unknown
    }
}

impl ValidateNapiValue for DaemonValue {
    unsafe fn validate(_env: sys::napi_env, _napi_val: sys::napi_value) -> Result<sys::napi_value> {
        Ok(ptr::null_mut())
    }
}

impl FromNapiValue for DaemonValue {
    unsafe fn from_napi_value(env: sys::napi_env, napi_val: sys::napi_value) -> Result<Self> {
        let mut reader = unsafe { JsReader::new(env)? };
        Ok(unsafe { reader.read(napi_val, Key::Root, 0)? }.unwrap_or_default())
    }
}

impl ToNapiValue for DaemonValue {
    unsafe fn to_napi_value(env: sys::napi_env, val: Self) -> Result<sys::napi_value> {
        unsafe { write(env, &val) }
    }
}

impl ToNapiValue for &DaemonValue {
    unsafe fn to_napi_value(env: sys::napi_env, val: Self) -> Result<sys::napi_value> {
        unsafe { write(env, val) }
    }
}

unsafe fn type_of(env: sys::napi_env, value: sys::napi_value) -> Result<i32> {
    let mut ty = 0;
    check_status!(unsafe { sys::napi_typeof(env, value, &mut ty) })?;
    Ok(ty)
}

/// What `toJSON` receives: the property or index the value sits under.
#[derive(Clone, Copy)]
enum Key {
    Root,
    Index(u32),
    Name(sys::napi_value),
}

/// Reads JS values for one conversion, reusing what repeats across them.
struct JsReader {
    env: sys::napi_env,
    to_json: sys::napi_value,
    buf: Vec<u8>,
}

impl JsReader {
    unsafe fn new(env: sys::napi_env) -> Result<Self> {
        let mut to_json = ptr::null_mut();
        check_status!(unsafe {
            sys::napi_create_string_utf8(env, c"toJSON".as_ptr(), 6, &mut to_json)
        })?;
        Ok(Self {
            env,
            to_json,
            buf: Vec::with_capacity(256),
        })
    }

    unsafe fn key(&mut self, key: Key) -> Result<sys::napi_value> {
        match key {
            Key::Name(name) => Ok(name),
            Key::Root => unsafe { <&str>::to_napi_value(self.env, "") },
            Key::Index(i) => unsafe { String::to_napi_value(self.env, i.to_string()) },
        }
    }

    /// `None` is a value `JSON.stringify` leaves out of an object: undefined,
    /// a function or a symbol.
    unsafe fn read(
        &mut self,
        mut value: sys::napi_value,
        key: Key,
        depth: usize,
    ) -> Result<Option<DaemonValue>> {
        let env = self.env;
        let mut ty = unsafe { type_of(env, value)? };
        if ty == sys::ValueType::napi_object {
            let mut to_json = ptr::null_mut();
            check_status!(unsafe {
                sys::napi_get_property(env, value, self.to_json, &mut to_json)
            })?;
            if unsafe { type_of(env, to_json)? } == sys::ValueType::napi_function {
                let arg = unsafe { self.key(key)? };
                let mut result = ptr::null_mut();
                check_status!(unsafe {
                    sys::napi_call_function(env, value, to_json, 1, &arg, &mut result)
                })?;
                value = result;
                ty = unsafe { type_of(env, value)? };
            }
        }
        Ok(Some(match ty {
            sys::ValueType::napi_null => DaemonValue::Null,
            sys::ValueType::napi_boolean => {
                let mut b = false;
                check_status!(unsafe { sys::napi_get_value_bool(env, value, &mut b) })?;
                DaemonValue::Bool(b)
            }
            sys::ValueType::napi_number => {
                let mut n = 0.0;
                check_status!(unsafe { sys::napi_get_value_double(env, value, &mut n) })?;
                DaemonValue::Number(n)
            }
            sys::ValueType::napi_bigint => unsafe { read_bigint(env, value)? },
            sys::ValueType::napi_string => DaemonValue::String(unsafe { self.string(value)? }),
            sys::ValueType::napi_object | sys::ValueType::napi_external => {
                if depth >= MAX_DEPTH {
                    return Err(Error::new(
                        Status::InvalidArg,
                        format!(
                            "Cannot send a value nested deeper than {MAX_DEPTH} levels; it may be circular"
                        ),
                    ));
                }
                let mut is_array = false;
                check_status!(unsafe { sys::napi_is_array(env, value, &mut is_array) })?;
                if is_array {
                    unsafe { self.array(value, depth)? }
                } else {
                    unsafe { self.object(value, depth)? }
                }
            }
            _ => return Ok(None),
        }))
    }

    unsafe fn array(&mut self, value: sys::napi_value, depth: usize) -> Result<DaemonValue> {
        let mut len = 0;
        check_status!(unsafe { sys::napi_get_array_length(self.env, value, &mut len) })?;
        let mut items = Vec::with_capacity(len as usize);
        for i in 0..len {
            let mut item = ptr::null_mut();
            check_status!(unsafe { sys::napi_get_element(self.env, value, i, &mut item) })?;
            // `JSON.stringify` writes what it leaves out of an object as null here.
            items.push(unsafe { self.read(item, Key::Index(i), depth + 1)? }.unwrap_or_default());
        }
        Ok(DaemonValue::Array(items))
    }

    unsafe fn object(&mut self, value: sys::napi_value, depth: usize) -> Result<DaemonValue> {
        let env = self.env;
        let mut keys = ptr::null_mut();
        check_status!(unsafe {
            sys::napi_get_all_property_names(
                env,
                value,
                sys::KeyCollectionMode::own_only,
                sys::KeyFilter::enumerable | sys::KeyFilter::skip_symbols,
                sys::KeyConversion::numbers_to_strings,
                &mut keys,
            )
        })?;
        let mut len = 0;
        check_status!(unsafe { sys::napi_get_array_length(env, keys, &mut len) })?;
        let mut entries = IndexMap::with_capacity(len as usize);
        for i in 0..len {
            let mut key = ptr::null_mut();
            check_status!(unsafe { sys::napi_get_element(env, keys, i, &mut key) })?;
            let mut item = ptr::null_mut();
            check_status!(unsafe { sys::napi_get_property(env, value, key, &mut item) })?;
            if let Some(item) = unsafe { self.read(item, Key::Name(key), depth + 1)? } {
                entries.insert(unsafe { self.string(key)? }, item);
            }
        }
        Ok(DaemonValue::Object(entries))
    }

    /// One call into the reused buffer when the string fits. UTF-8 output
    /// writes an unpaired surrogate as U+FFFD, so a U+FFFD is checked against
    /// the UTF-16, and a real unpaired surrogate refused rather than replaced.
    unsafe fn string(&mut self, value: sys::napi_value) -> Result<String> {
        let mut len = 0;
        loop {
            let cap = self.buf.capacity();
            check_status!(unsafe {
                sys::napi_get_value_string_utf8(
                    self.env,
                    value,
                    self.buf.as_mut_ptr().cast(),
                    cap,
                    &mut len,
                )
            })?;
            // A string that did not fit is cut at a character boundary, up to
            // four bytes short of the buffer.
            if len + 4 < cap {
                break;
            }
            check_status!(unsafe {
                sys::napi_get_value_string_utf8(self.env, value, ptr::null_mut(), 0, &mut len)
            })?;
            self.buf.reserve(len + 8);
        }
        // SAFETY: napi wrote `len` bytes of UTF-8.
        let bytes = unsafe { std::slice::from_raw_parts(self.buf.as_ptr(), len) };
        if bytes.windows(3).any(|w| w == [0xef, 0xbf, 0xbd]) {
            return unsafe { read_utf16(self.env, value) };
        }
        Ok(unsafe { String::from_utf8_unchecked(bytes.to_vec()) })
    }
}

/// A Rust string holds no unpaired UTF-16 surrogate, so one is refused rather
/// than replaced.
unsafe fn read_utf16(env: sys::napi_env, value: sys::napi_value) -> Result<String> {
    let mut len = 0;
    check_status!(unsafe {
        sys::napi_get_value_string_utf16(env, value, ptr::null_mut(), 0, &mut len)
    })?;
    let mut units = vec![0u16; len + 1];
    check_status!(unsafe {
        sys::napi_get_value_string_utf16(env, value, units.as_mut_ptr(), len + 1, &mut len)
    })?;
    units.truncate(len);
    String::from_utf16(&units).map_err(|_| {
        Error::new(
            Status::InvalidArg,
            "Cannot send a string with an unpaired UTF-16 surrogate to the Nx daemon",
        )
    })
}

unsafe fn read_bigint(env: sys::napi_env, value: sys::napi_value) -> Result<DaemonValue> {
    // A null sign and buffer ask only for the word count.
    let mut count = 0;
    check_status!(unsafe {
        sys::napi_get_value_bigint_words(env, value, ptr::null_mut(), &mut count, ptr::null_mut())
    })?;
    let mut sign = 0;
    let mut words = vec![0u64; count];
    check_status!(unsafe {
        sys::napi_get_value_bigint_words(env, value, &mut sign, &mut count, words.as_mut_ptr())
    })?;
    Ok(DaemonValue::BigInt {
        negative: sign == 1,
        words,
    })
}

unsafe fn write(env: sys::napi_env, value: &DaemonValue) -> Result<sys::napi_value> {
    let mut result = ptr::null_mut();
    match value {
        DaemonValue::Null => check_status!(unsafe { sys::napi_get_null(env, &mut result) })?,
        DaemonValue::Bool(b) => {
            check_status!(unsafe { sys::napi_get_boolean(env, *b, &mut result) })?
        }
        DaemonValue::Number(n) => {
            check_status!(unsafe { sys::napi_create_double(env, *n, &mut result) })?
        }
        DaemonValue::BigInt { negative, words } => check_status!(unsafe {
            sys::napi_create_bigint_words(
                env,
                i32::from(*negative),
                words.len(),
                words.as_ptr(),
                &mut result,
            )
        })?,
        DaemonValue::String(s) => check_status!(unsafe {
            sys::napi_create_string_utf8(env, s.as_ptr().cast(), s.len() as isize, &mut result)
        })?,
        DaemonValue::Array(items) => {
            check_status!(unsafe {
                sys::napi_create_array_with_length(env, items.len(), &mut result)
            })?;
            for (i, item) in items.iter().enumerate() {
                let item = unsafe { write(env, item)? };
                check_status!(unsafe { sys::napi_set_element(env, result, i as u32, item) })?;
            }
        }
        DaemonValue::Object(entries) => {
            check_status!(unsafe { sys::napi_create_object(env, &mut result) })?;
            for (key, item) in entries {
                let mut js_key = ptr::null_mut();
                check_status!(unsafe {
                    sys::napi_create_string_utf8(
                        env,
                        key.as_ptr().cast(),
                        key.len() as isize,
                        &mut js_key,
                    )
                })?;
                let item = unsafe { write(env, item)? };
                check_status!(unsafe { sys::napi_set_property(env, result, js_key, item) })?;
            }
        }
    }
    Ok(result)
}

/// Marks a BigInt for a serializer that is not human-readable: a sign byte,
/// then little-endian 64-bit words, the layout of the MessagePack BigInt
/// extension.
pub(crate) const BIGINT: &str = "$nx::BigInt";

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
