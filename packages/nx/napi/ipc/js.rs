//! Converts serde types to and from JS values with `JSON.stringify`'s rules:
//! `toJSON` is honored, undefined, functions and symbols are left out of
//! objects and read as null in arrays, and BigInts survive. A string with an
//! unpaired UTF-16 surrogate is refused, since Rust cannot hold it. Values are
//! built through `JsSink`, so they get its key cache and batched properties.

use napi::bindgen_prelude::*;
use napi::sys;
use serde::de::value::{BytesDeserializer, MapAccessDeserializer, StringDeserializer};
use serde::de::{
    self, DeserializeOwned, DeserializeSeed, IntoDeserializer, MapAccess, SeqAccess, Visitor,
};
use serde::ser::{self, Serialize};
use std::borrow::Cow;
use std::fmt;
use std::ptr;
use std::sync::{OnceLock, mpsc};

use super::to_js::JsSink;
use super::value::{JsReader, Key, read_bigint};
use nx_core::ipc::sink_serializer::SinkSerializer;
use nx_core::ipc::value::{DaemonValue, MAX_DEPTH, bigint_bytes};

type JsResult<T> = std::result::Result<T, JsError>;

/// A value that crosses napi as the JS value its serde form describes.
pub struct Js<T>(pub T);

impl<T> TypeName for Js<T> {
    fn type_name() -> &'static str {
        "Js"
    }

    fn value_type() -> ValueType {
        ValueType::Unknown
    }
}

impl<T> ValidateNapiValue for Js<T> {
    unsafe fn validate(_env: sys::napi_env, _napi_val: sys::napi_value) -> Result<sys::napi_value> {
        Ok(ptr::null_mut())
    }
}

impl<T: DeserializeOwned> FromNapiValue for Js<T> {
    unsafe fn from_napi_value(env: sys::napi_env, value: sys::napi_value) -> Result<Self> {
        unsafe { read(&mut JsReader::new(env), value) }.map(Js)
    }
}

/// `Js::from_napi_value` with a reader that several values share.
///
/// # Safety
/// `value` must belong to the reader's env, on its JS thread, and the reader
/// must have been made in the same native call.
pub(crate) unsafe fn read<T: DeserializeOwned>(
    reader: &mut JsReader,
    value: sys::napi_value,
) -> Result<T> {
    T::deserialize(JsDeserializer {
        reader,
        value,
        key: Key::Root,
        depth: 0,
        resolved: None,
    })
    .map_err(|e| Error::new(Status::InvalidArg, e.to_string()))
}

impl<T: Serialize> Js<T> {
    /// # Safety
    /// `env` must be the current JS thread's env.
    pub unsafe fn to_napi_value_inner(&self, env: sys::napi_env) -> Result<sys::napi_value> {
        let mut sink = unsafe { JsSink::new(env) };
        self.0
            .serialize(SinkSerializer::new(&mut sink))
            .map_err(|e| Error::from_reason(e.0))
    }
}

impl<T: Serialize + Send + 'static> ToNapiValue for Js<T> {
    unsafe fn to_napi_value(env: sys::napi_env, val: Self) -> Result<sys::napi_value> {
        let span = nx_core::profiler::start();
        let value = unsafe { val.to_napi_value_inner(env) };
        drop_off_thread(val.0);
        if span.is_some() {
            let name = format!("napi::toJs<{}>", std::any::type_name::<T>());
            nx_core::profiler::record(&name, span);
        }
        value
    }
}

/// Frees a value on a background thread. A large result takes milliseconds
/// to free, and once it is converted the JS thread has no use for it.
fn drop_off_thread<T: Send + 'static>(value: T) {
    static DROPPER: OnceLock<Option<mpsc::Sender<Box<dyn Send>>>> = OnceLock::new();
    let dropper = DROPPER.get_or_init(|| {
        let (sender, receiver) = mpsc::channel::<Box<dyn Send>>();
        std::thread::Builder::new()
            .name("nx-js-drop".into())
            .spawn(move || receiver.into_iter().for_each(drop))
            .ok()
            .map(|_| sender)
    });
    if let Some(dropper) = dropper {
        // A send fails only if the thread is gone; the value then drops here.
        let _ = dropper.send(Box::new(value));
    }
}

#[derive(Debug)]
pub enum JsError {
    Message(String),
    /// Built for each variant of an untagged enum that does not match, and
    /// mostly dropped unread, so its text waits for `Display`.
    MissingField(&'static str),
}

impl fmt::Display for JsError {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        match self {
            JsError::Message(message) => f.write_str(message),
            JsError::MissingField(field) => write!(f, "missing field `{field}`"),
        }
    }
}

impl std::error::Error for JsError {}

impl de::Error for JsError {
    fn custom<T: fmt::Display>(message: T) -> Self {
        JsError::Message(message.to_string())
    }

    fn missing_field(field: &'static str) -> Self {
        JsError::MissingField(field)
    }
}

impl ser::Error for JsError {
    fn custom<T: fmt::Display>(message: T) -> Self {
        JsError::Message(message.to_string())
    }
}

fn js_error(error: Error) -> JsError {
    JsError::Message(error.reason.clone())
}

fn skipped_in_objects(ty: i32) -> bool {
    matches!(
        ty,
        sys::ValueType::napi_undefined
            | sys::ValueType::napi_function
            | sys::ValueType::napi_symbol
    )
}

struct JsDeserializer<'r> {
    reader: &'r mut JsReader,
    value: sys::napi_value,
    key: Key,
    depth: usize,
    /// The type of `value` when its `toJSON` already ran.
    resolved: Option<i32>,
}

impl JsDeserializer<'_> {
    fn resolve(&mut self) -> JsResult<(sys::napi_value, i32)> {
        match self.resolved {
            Some(ty) => Ok((self.value, ty)),
            None => unsafe { self.reader.resolve(self.value, self.key) }.map_err(js_error),
        }
    }

    fn nested(&self) -> JsResult<usize> {
        if self.depth >= MAX_DEPTH {
            return Err(JsError::Message(format!(
                "Cannot send a value nested deeper than {MAX_DEPTH} levels; it may be circular"
            )));
        }
        Ok(self.depth + 1)
    }
}

impl<'de> de::Deserializer<'de> for JsDeserializer<'_> {
    type Error = JsError;

    fn deserialize_any<V: Visitor<'de>>(mut self, visitor: V) -> JsResult<V::Value> {
        let env = self.reader.env;
        let (value, ty) = self.resolve()?;
        match ty {
            sys::ValueType::napi_boolean => {
                let mut b = false;
                check_status!(unsafe { sys::napi_get_value_bool(env, value, &mut b) })
                    .map_err(js_error)?;
                visitor.visit_bool(b)
            }
            sys::ValueType::napi_number => {
                let mut n = 0.0;
                check_status!(unsafe { sys::napi_get_value_double(env, value, &mut n) })
                    .map_err(js_error)?;
                // An integral number reads as an integer, so integer fields
                // accept it.
                if n.fract() == 0.0 && n.abs() < 9_007_199_254_740_992.0 {
                    if n >= 0.0 {
                        visitor.visit_u64(n as u64)
                    } else {
                        visitor.visit_i64(n as i64)
                    }
                } else {
                    visitor.visit_f64(n)
                }
            }
            sys::ValueType::napi_bigint => {
                let DaemonValue::BigInt { negative, words } =
                    unsafe { read_bigint(env, value) }.map_err(js_error)?
                else {
                    unreachable!()
                };
                let bytes = bigint_bytes(negative, &words);
                visitor.visit_newtype_struct(BytesDeserializer::<JsError>::new(&bytes))
            }
            sys::ValueType::napi_string => {
                visitor.visit_string(unsafe { self.reader.string(value) }.map_err(js_error)?)
            }
            sys::ValueType::napi_object | sys::ValueType::napi_external => {
                let depth = self.nested()?;
                let mut is_array = false;
                check_status!(unsafe { sys::napi_is_array(env, value, &mut is_array) })
                    .map_err(js_error)?;
                if is_array {
                    let mut len = 0;
                    check_status!(unsafe { sys::napi_get_array_length(env, value, &mut len) })
                        .map_err(js_error)?;
                    visitor.visit_seq(JsSeq {
                        reader: self.reader,
                        array: value,
                        len,
                        index: 0,
                        depth,
                    })
                } else {
                    visitor.visit_map(unsafe { JsMap::new(self.reader, value, depth) }?)
                }
            }
            // null, and in an array undefined, a function or a symbol.
            _ => visitor.visit_unit(),
        }
    }

    fn deserialize_option<V: Visitor<'de>>(mut self, visitor: V) -> JsResult<V::Value> {
        let (value, ty) = self.resolve()?;
        if ty == sys::ValueType::napi_null || skipped_in_objects(ty) {
            return visitor.visit_none();
        }
        visitor.visit_some(JsDeserializer {
            value,
            resolved: Some(ty),
            ..self
        })
    }

    fn deserialize_newtype_struct<V: Visitor<'de>>(
        self,
        _name: &'static str,
        visitor: V,
    ) -> JsResult<V::Value> {
        visitor.visit_newtype_struct(self)
    }

    /// A unit variant is its name; any other variant is an object of its name
    /// to its content.
    fn deserialize_enum<V: Visitor<'de>>(
        mut self,
        _name: &'static str,
        _variants: &'static [&'static str],
        visitor: V,
    ) -> JsResult<V::Value> {
        let (value, ty) = self.resolve()?;
        match ty {
            sys::ValueType::napi_string => {
                let name = unsafe { self.reader.string(value) }.map_err(js_error)?;
                visitor.visit_enum(name.into_deserializer())
            }
            sys::ValueType::napi_object => {
                let depth = self.nested()?;
                visitor.visit_enum(MapAccessDeserializer::new(unsafe {
                    JsMap::new(self.reader, value, depth)
                }?))
            }
            _ => Err(JsError::Message(
                "An enum must be a string or an object with one key".into(),
            )),
        }
    }

    fn is_human_readable(&self) -> bool {
        false
    }

    serde::forward_to_deserialize_any! {
        bool i8 i16 i32 i64 i128 u8 u16 u32 u64 u128 f32 f64 char str string
        bytes byte_buf unit unit_struct seq tuple tuple_struct map struct
        identifier ignored_any
    }
}

struct JsSeq<'r> {
    reader: &'r mut JsReader,
    array: sys::napi_value,
    len: u32,
    index: u32,
    depth: usize,
}

impl<'de> SeqAccess<'de> for JsSeq<'_> {
    type Error = JsError;

    fn next_element_seed<T: DeserializeSeed<'de>>(
        &mut self,
        seed: T,
    ) -> JsResult<Option<T::Value>> {
        if self.index == self.len {
            return Ok(None);
        }
        let index = self.index;
        self.index += 1;
        let mut item = ptr::null_mut();
        check_status!(unsafe {
            sys::napi_get_element(self.reader.env, self.array, index, &mut item)
        })
        .map_err(js_error)?;
        seed.deserialize(JsDeserializer {
            reader: self.reader,
            value: item,
            key: Key::Index(index),
            depth: self.depth,
            resolved: None,
        })
        .map(Some)
    }

    fn size_hint(&self) -> Option<usize> {
        Some((self.len - self.index) as usize)
    }
}

struct JsMap<'r> {
    reader: &'r mut JsReader,
    object: sys::napi_value,
    keys: sys::napi_value,
    len: u32,
    index: u32,
    depth: usize,
    /// The value under the key just read, after its `toJSON`, and its type.
    pending: Option<(sys::napi_value, i32)>,
}

impl<'r> JsMap<'r> {
    unsafe fn new(
        reader: &'r mut JsReader,
        object: sys::napi_value,
        depth: usize,
    ) -> JsResult<Self> {
        let env = reader.env;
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
        })
        .map_err(js_error)?;
        let mut len = 0;
        check_status!(unsafe { sys::napi_get_array_length(env, keys, &mut len) })
            .map_err(js_error)?;
        Ok(Self {
            reader,
            object,
            keys,
            len,
            index: 0,
            depth,
            pending: None,
        })
    }
}

impl<'de> MapAccess<'de> for JsMap<'_> {
    type Error = JsError;

    fn next_key_seed<K: DeserializeSeed<'de>>(&mut self, seed: K) -> JsResult<Option<K::Value>> {
        let env = self.reader.env;
        while self.index < self.len {
            let mut key = ptr::null_mut();
            check_status!(unsafe { sys::napi_get_element(env, self.keys, self.index, &mut key) })
                .map_err(js_error)?;
            self.index += 1;
            let mut item = ptr::null_mut();
            check_status!(unsafe { sys::napi_get_property(env, self.object, key, &mut item) })
                .map_err(js_error)?;
            let (item, ty) =
                unsafe { self.reader.resolve(item, Key::Name(key)) }.map_err(js_error)?;
            if skipped_in_objects(ty) {
                continue;
            }
            self.pending = Some((item, ty));
            // Field names only need a borrow; a map key that keeps it copies it.
            return match unsafe { self.reader.str(key) }.map_err(js_error)? {
                Cow::Borrowed(name) => seed.deserialize(name.into_deserializer()),
                Cow::Owned(name) => seed.deserialize(StringDeserializer::<JsError>::new(name)),
            }
            .map(Some);
        }
        Ok(None)
    }

    fn next_value_seed<V: DeserializeSeed<'de>>(&mut self, seed: V) -> JsResult<V::Value> {
        let (value, ty) = self
            .pending
            .take()
            .ok_or_else(|| JsError::Message("A map value was read before its key".into()))?;
        seed.deserialize(JsDeserializer {
            reader: self.reader,
            value,
            key: Key::Root,
            depth: self.depth,
            resolved: Some(ty),
        })
    }

    fn size_hint(&self) -> Option<usize> {
        Some((self.len - self.index) as usize)
    }
}
