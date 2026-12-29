//! A JS value as `JSON.stringify` sees it, plus BigInt, except that a string
//! with an unpaired UTF-16 surrogate is refused. It converts to and from JS
//! directly, so values cross the binding without a serialization format and
//! at any size; napi's own JSON value conversion refuses more than a million
//! values.

use indexmap::IndexMap;
use napi::bindgen_prelude::*;
use napi::sys;
use serde::de::{self, MapAccess, SeqAccess, Visitor};
use serde::ser::{self, SerializeMap, SerializeSeq};
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use std::borrow::Cow;
use std::ffi::CStr;
use std::fmt;

use super::js::Js;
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
pub(crate) const MAX_DEPTH: usize = 512;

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

    /// The value as JavaScript's `String()` writes it, except that a number is
    /// never in exponent form.
    pub fn to_js_string(&self) -> String {
        match self {
            DaemonValue::Null => "null".into(),
            DaemonValue::Bool(b) => b.to_string(),
            DaemonValue::Number(n) if n.is_infinite() => {
                if *n > 0.0 { "Infinity" } else { "-Infinity" }.into()
            }
            // Adding zero drops the sign of -0.
            DaemonValue::Number(n) => (n + 0.0).to_string(),
            DaemonValue::BigInt { negative, words } => bigint_to_decimal(*negative, words),
            DaemonValue::String(s) => s.clone(),
            DaemonValue::Array(items) => items
                .iter()
                .map(|item| match item {
                    DaemonValue::Null => String::new(),
                    item => item.to_js_string(),
                })
                .collect::<Vec<_>>()
                .join(","),
            DaemonValue::Object(_) => "[object Object]".into(),
        }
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
        unsafe { Js::<DaemonValue>::from_napi_value(env, napi_val) }.map(|value| value.0)
    }
}

impl ToNapiValue for DaemonValue {
    unsafe fn to_napi_value(env: sys::napi_env, val: Self) -> Result<sys::napi_value> {
        unsafe { Js(val).to_napi_value_inner(env) }
    }
}

impl ToNapiValue for &DaemonValue {
    unsafe fn to_napi_value(env: sys::napi_env, val: Self) -> Result<sys::napi_value> {
        unsafe { Js(val).to_napi_value_inner(env) }
    }
}

pub(crate) unsafe fn type_of(env: sys::napi_env, value: sys::napi_value) -> Result<i32> {
    let mut ty = 0;
    check_status!(unsafe { sys::napi_typeof(env, value, &mut ty) })?;
    Ok(ty)
}

/// What `toJSON` receives: the property or index the value sits under.
#[derive(Clone, Copy)]
pub(crate) enum Key {
    Root,
    Index(u32),
    Name(sys::napi_value),
}

/// Reads JS values for one conversion, reusing what repeats across them. A
/// reader may serve one small object, so each builtin is looked up when a value
/// first needs it.
pub(crate) struct JsReader {
    pub(crate) env: sys::napi_env,
    to_json: Option<sys::napi_value>,
    object_prototype: Option<sys::napi_value>,
    array_prototype: Option<sys::napi_value>,
    wrappers: Option<Wrappers>,
    buf: Vec<u8>,
}

/// What reads the instances JSON unboxes.
#[derive(Clone, Copy)]
struct Wrappers {
    /// `Number`, `String` and `Boolean`.
    constructors: [sys::napi_value; 3],
    /// `Boolean.prototype.valueOf`, which reads a Boolean's own value as JSON
    /// does, whatever the object's `valueOf` is.
    boolean_value_of: sys::napi_value,
}

unsafe fn named_property(
    env: sys::napi_env,
    object: sys::napi_value,
    name: &CStr,
) -> Result<sys::napi_value> {
    let mut value = ptr::null_mut();
    check_status!(unsafe { sys::napi_get_named_property(env, object, name.as_ptr(), &mut value) })?;
    Ok(value)
}

unsafe fn global(env: sys::napi_env, name: &CStr) -> Result<sys::napi_value> {
    let mut global = ptr::null_mut();
    check_status!(unsafe { sys::napi_get_global(env, &mut global) })?;
    unsafe { named_property(env, global, name) }
}

impl JsReader {
    pub(crate) fn new(env: sys::napi_env) -> Self {
        Self {
            env,
            to_json: None,
            object_prototype: None,
            array_prototype: None,
            wrappers: None,
            buf: Vec::with_capacity(256),
        }
    }

    unsafe fn json_method_key(&mut self) -> Result<sys::napi_value> {
        if let Some(key) = self.to_json {
            return Ok(key);
        }
        let key = unsafe { <&str>::to_napi_value(self.env, "toJSON")? };
        Ok(*self.to_json.insert(key))
    }

    /// Whether `prototype` is `Object.prototype` or `Array.prototype`, whose
    /// instances need no unboxing check.
    unsafe fn is_plain(&mut self, prototype: sys::napi_value) -> Result<bool> {
        let env = self.env;
        for (plain, name) in [
            (&mut self.object_prototype, c"Object"),
            (&mut self.array_prototype, c"Array"),
        ] {
            let plain = match *plain {
                Some(plain) => plain,
                None => {
                    let constructor = unsafe { global(env, name)? };
                    *plain.insert(unsafe { named_property(env, constructor, c"prototype")? })
                }
            };
            let mut same = false;
            check_status!(unsafe { sys::napi_strict_equals(env, prototype, plain, &mut same) })?;
            if same {
                return Ok(true);
            }
        }
        Ok(false)
    }

    unsafe fn wrappers(&mut self) -> Result<Wrappers> {
        if let Some(wrappers) = self.wrappers {
            return Ok(wrappers);
        }
        let env = self.env;
        let boolean = unsafe { global(env, c"Boolean")? };
        let prototype = unsafe { named_property(env, boolean, c"prototype")? };
        let wrappers = Wrappers {
            constructors: [
                unsafe { global(env, c"Number")? },
                unsafe { global(env, c"String")? },
                boolean,
            ],
            boolean_value_of: unsafe { named_property(env, prototype, c"valueOf")? },
        };
        Ok(*self.wrappers.insert(wrappers))
    }

    unsafe fn key(&mut self, key: Key) -> Result<sys::napi_value> {
        match key {
            Key::Name(name) => Ok(name),
            Key::Root => unsafe { <&str>::to_napi_value(self.env, "") },
            Key::Index(i) => unsafe { String::to_napi_value(self.env, i.to_string()) },
        }
    }

    /// The value `JSON.stringify` would write in place of `value`, after its
    /// `toJSON` and unboxing, and that value's type.
    pub(crate) unsafe fn resolve(
        &mut self,
        value: sys::napi_value,
        key: Key,
    ) -> Result<(sys::napi_value, i32)> {
        let env = self.env;
        let ty = unsafe { type_of(env, value)? };
        if ty != sys::ValueType::napi_object {
            return Ok((value, ty));
        }
        let to_json_key = unsafe { self.json_method_key()? };
        let mut to_json = ptr::null_mut();
        check_status!(unsafe { sys::napi_get_property(env, value, to_json_key, &mut to_json) })?;
        if unsafe { type_of(env, to_json)? } != sys::ValueType::napi_function {
            return unsafe { self.unbox(value) };
        }
        let arg = unsafe { self.key(key)? };
        let mut result = ptr::null_mut();
        check_status!(unsafe {
            sys::napi_call_function(env, value, to_json, 1, &arg, &mut result)
        })?;
        let ty = unsafe { type_of(env, result)? };
        if ty != sys::ValueType::napi_object {
            return Ok((result, ty));
        }
        unsafe { self.unbox(result) }
    }

    /// An object's primitive when it is a `Number`, `String` or `Boolean`,
    /// converted as `JSON.stringify` converts it.
    unsafe fn unbox(&mut self, object: sys::napi_value) -> Result<(sys::napi_value, i32)> {
        let env = self.env;
        let mut prototype = ptr::null_mut();
        check_status!(unsafe { sys::napi_get_prototype(env, object, &mut prototype) })?;
        if unsafe { self.is_plain(prototype)? } {
            return Ok((object, sys::ValueType::napi_object));
        }
        let wrappers = unsafe { self.wrappers()? };
        for (i, wrapper) in wrappers.constructors.into_iter().enumerate() {
            let mut is_wrapper = false;
            check_status!(unsafe { sys::napi_instanceof(env, object, wrapper, &mut is_wrapper) })?;
            if !is_wrapper {
                continue;
            }
            let mut result = ptr::null_mut();
            let (status, ty) = match i {
                0 => (
                    unsafe { sys::napi_coerce_to_number(env, object, &mut result) },
                    sys::ValueType::napi_number,
                ),
                1 => (
                    unsafe { sys::napi_coerce_to_string(env, object, &mut result) },
                    sys::ValueType::napi_string,
                ),
                _ => (
                    unsafe {
                        sys::napi_call_function(
                            env,
                            object,
                            wrappers.boolean_value_of,
                            0,
                            ptr::null(),
                            &mut result,
                        )
                    },
                    sys::ValueType::napi_boolean,
                ),
            };
            check_status!(status)?;
            return Ok((result, ty));
        }
        Ok((object, sys::ValueType::napi_object))
    }

    /// One call into the reused buffer when the string fits. UTF-8 output
    /// writes an unpaired surrogate as U+FFFD, so a U+FFFD is checked against
    /// the UTF-16, and a real unpaired surrogate refused rather than replaced.
    pub(crate) unsafe fn string(&mut self, value: sys::napi_value) -> Result<String> {
        Ok(unsafe { self.str(value)? }.into_owned())
    }

    /// `string`, borrowed from the reused buffer unless the UTF-16 check ran.
    pub(crate) unsafe fn str(&mut self, value: sys::napi_value) -> Result<Cow<'_, str>> {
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
            return unsafe { read_utf16(self.env, value) }.map(Cow::Owned);
        }
        // SAFETY: napi wrote UTF-8.
        Ok(Cow::Borrowed(unsafe {
            std::str::from_utf8_unchecked(bytes)
        }))
    }
}

/// A Rust string holds no unpaired UTF-16 surrogate, so a value read here
/// refuses one rather than change it. Plain `String` parameters go through
/// napi's own conversion, which writes U+FFFD, as replies do.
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
            "Cannot send a string with an unpaired UTF-16 surrogate",
        )
    })
}

fn bigint_to_decimal(negative: bool, words: &[u64]) -> String {
    const CHUNK: u128 = 10_000_000_000_000_000_000;
    let mut words = words.to_vec();
    let mut chunks = Vec::new();
    while words.iter().any(|word| *word != 0) {
        let mut remainder = 0;
        for word in words.iter_mut().rev() {
            let n = (remainder << 64) | u128::from(*word);
            *word = (n / CHUNK) as u64;
            remainder = n % CHUNK;
        }
        chunks.push(remainder);
    }
    let Some(first) = chunks.pop() else {
        return "0".into();
    };
    let mut text = format!("{}{first}", if negative { "-" } else { "" });
    for chunk in chunks.iter().rev() {
        text.push_str(&format!("{chunk:019}"));
    }
    text
}

pub(crate) unsafe fn read_bigint(
    env: sys::napi_env,
    value: sys::napi_value,
) -> Result<DaemonValue> {
    // A null sign and buffer ask only for the word count.
    let mut count = 0;
    check_status!(unsafe {
        sys::napi_get_value_bigint_words(env, value, ptr::null_mut(), &mut count, ptr::null_mut())
    })?;
    // N-API reports zero with no words; the wire format needs at least one.
    let mut sign = 0;
    let mut words = vec![0u64; count.max(1)];
    check_status!(unsafe {
        sys::napi_get_value_bigint_words(env, value, &mut sign, &mut count, words.as_mut_ptr())
    })?;
    Ok(DaemonValue::BigInt {
        negative: sign == 1,
        words,
    })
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
    fn writes_text_as_js_string_does() {
        let bigint = |negative, words: &[u64]| DaemonValue::BigInt {
            negative,
            words: words.to_vec(),
        };
        let json = |text| serde_json::from_str::<DaemonValue>(text).unwrap();

        for (value, text) in [
            (bigint(false, &[5]), "5"),
            (bigint(true, &[5]), "-5"),
            (bigint(false, &[]), "0"),
            // 2n ** 64n, 10n ** 19n and 2n ** 128n - 1n
            (bigint(false, &[0, 1]), "18446744073709551616"),
            (
                bigint(false, &[10_000_000_000_000_000_000]),
                "10000000000000000000",
            ),
            (
                bigint(false, &[u64::MAX, u64::MAX]),
                "340282366920938463463374607431768211455",
            ),
            (json("\"a\""), "a"),
            (json("null"), "null"),
            (json("true"), "true"),
            (json("5"), "5"),
            (json("-0.0"), "0"),
            (json("1.5"), "1.5"),
            (DaemonValue::Number(f64::NAN), "NaN"),
            (DaemonValue::Number(f64::NEG_INFINITY), "-Infinity"),
            (json(r#"["a", null, [1, 2]]"#), "a,,1,2"),
            (json(r#"{ "a": 1 }"#), "[object Object]"),
        ] {
            assert_eq!(value.to_js_string(), text);
        }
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
