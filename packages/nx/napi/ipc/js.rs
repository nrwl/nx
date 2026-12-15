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
use nx_core::ipc::decode::Sink;
use nx_core::ipc::message_pack::bigint_parts;
use nx_core::ipc::value::{BIGINT, DaemonValue, MAX_DEPTH, bigint_bytes};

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
            .serialize(SinkSerializer {
                sink: &mut sink,
                bigint: false,
            })
            .map_err(|e| Error::from_reason(e.to_string()))
    }
}

impl<T: Serialize + Send + 'static> ToNapiValue for Js<T> {
    unsafe fn to_napi_value(env: sys::napi_env, val: Self) -> Result<sys::napi_value> {
        let span = crate::profiler::start();
        let value = unsafe { val.to_napi_value_inner(env) };
        drop_off_thread(val.0);
        if span.is_some() {
            let name = format!("napi::toJs<{}>", std::any::type_name::<T>());
            crate::profiler::record(&name, span);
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

/// Builds the JS value of a serde value through a `Sink`.
pub struct SinkSerializer<'s, S> {
    sink: &'s mut S,
    /// The next bytes are a BigInt's.
    bigint: bool,
}

fn sink_error(message: String) -> JsError {
    JsError::Message(message)
}

impl<'s, S: Sink> SinkSerializer<'s, S> {
    pub(crate) fn new(sink: &'s mut S) -> Self {
        Self {
            sink,
            bigint: false,
        }
    }

    fn wrap(sink: &mut S, variant: &str, value: S::Value) -> JsResult<S::Value> {
        let key = sink.key(variant, false).map_err(sink_error)?;
        sink.object(vec![(key, value)]).map_err(sink_error)
    }
}

impl<'s, S: Sink> ser::Serializer for SinkSerializer<'s, S> {
    type Ok = S::Value;
    type Error = JsError;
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

    fn serialize_bool(self, b: bool) -> JsResult<S::Value> {
        self.sink.bool(b).map_err(sink_error)
    }
    fn serialize_i8(self, n: i8) -> JsResult<S::Value> {
        self.serialize_f64(f64::from(n))
    }
    fn serialize_i16(self, n: i16) -> JsResult<S::Value> {
        self.serialize_f64(f64::from(n))
    }
    fn serialize_i32(self, n: i32) -> JsResult<S::Value> {
        self.serialize_f64(f64::from(n))
    }
    fn serialize_i64(self, n: i64) -> JsResult<S::Value> {
        self.serialize_f64(n as f64)
    }
    fn serialize_u8(self, n: u8) -> JsResult<S::Value> {
        self.serialize_f64(f64::from(n))
    }
    fn serialize_u16(self, n: u16) -> JsResult<S::Value> {
        self.serialize_f64(f64::from(n))
    }
    fn serialize_u32(self, n: u32) -> JsResult<S::Value> {
        self.serialize_f64(f64::from(n))
    }
    fn serialize_u64(self, n: u64) -> JsResult<S::Value> {
        self.serialize_f64(n as f64)
    }
    fn serialize_f32(self, n: f32) -> JsResult<S::Value> {
        self.serialize_f64(f64::from(n))
    }
    fn serialize_f64(self, n: f64) -> JsResult<S::Value> {
        self.sink.number(n).map_err(sink_error)
    }
    fn serialize_char(self, c: char) -> JsResult<S::Value> {
        self.serialize_str(c.encode_utf8(&mut [0; 4]))
    }
    fn serialize_str(self, s: &str) -> JsResult<S::Value> {
        self.sink.string(s, false).map_err(sink_error)
    }
    fn serialize_bytes(self, bytes: &[u8]) -> JsResult<S::Value> {
        if self.bigint {
            let (negative, words) = bigint_parts(bytes);
            self.sink.bigint(negative, words).map_err(sink_error)
        } else {
            self.sink.binary(bytes).map_err(sink_error)
        }
    }
    fn serialize_none(self) -> JsResult<S::Value> {
        self.sink.null().map_err(sink_error)
    }
    fn serialize_some<T: Serialize + ?Sized>(self, value: &T) -> JsResult<S::Value> {
        value.serialize(self)
    }
    fn serialize_unit(self) -> JsResult<S::Value> {
        self.sink.null().map_err(sink_error)
    }
    fn serialize_unit_struct(self, _name: &'static str) -> JsResult<S::Value> {
        self.sink.null().map_err(sink_error)
    }
    fn serialize_unit_variant(
        self,
        _name: &'static str,
        _index: u32,
        variant: &'static str,
    ) -> JsResult<S::Value> {
        self.serialize_str(variant)
    }
    fn serialize_newtype_struct<T: Serialize + ?Sized>(
        self,
        name: &'static str,
        value: &T,
    ) -> JsResult<S::Value> {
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
    ) -> JsResult<S::Value> {
        let inner = value.serialize(SinkSerializer {
            sink: &mut *self.sink,
            bigint: false,
        })?;
        Self::wrap(self.sink, variant, inner)
    }
    fn serialize_seq(self, len: Option<usize>) -> JsResult<SeqBuilder<'s, S>> {
        Ok(SeqBuilder {
            sink: self.sink,
            items: Vec::with_capacity(len.unwrap_or(0)),
            variant: None,
        })
    }
    fn serialize_tuple(self, len: usize) -> JsResult<SeqBuilder<'s, S>> {
        self.serialize_seq(Some(len))
    }
    fn serialize_tuple_struct(
        self,
        _name: &'static str,
        len: usize,
    ) -> JsResult<SeqBuilder<'s, S>> {
        self.serialize_seq(Some(len))
    }
    fn serialize_tuple_variant(
        self,
        _name: &'static str,
        _index: u32,
        variant: &'static str,
        len: usize,
    ) -> JsResult<SeqBuilder<'s, S>> {
        Ok(SeqBuilder {
            sink: self.sink,
            items: Vec::with_capacity(len),
            variant: Some(variant),
        })
    }
    fn serialize_map(self, len: Option<usize>) -> JsResult<MapBuilder<'s, S>> {
        Ok(MapBuilder {
            sink: self.sink,
            entries: Vec::with_capacity(len.unwrap_or(0)),
            key: None,
            variant: None,
        })
    }
    fn serialize_struct(self, _name: &'static str, len: usize) -> JsResult<MapBuilder<'s, S>> {
        self.serialize_map(Some(len))
    }
    fn serialize_struct_variant(
        self,
        _name: &'static str,
        _index: u32,
        variant: &'static str,
        len: usize,
    ) -> JsResult<MapBuilder<'s, S>> {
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
    fn push<T: Serialize + ?Sized>(&mut self, value: &T) -> JsResult<()> {
        let item = value.serialize(SinkSerializer {
            sink: &mut *self.sink,
            bigint: false,
        })?;
        self.items.push(item);
        Ok(())
    }

    fn finish(self) -> JsResult<S::Value> {
        let array = self.sink.array(self.items).map_err(sink_error)?;
        match self.variant {
            Some(variant) => SinkSerializer::wrap(self.sink, variant, array),
            None => Ok(array),
        }
    }
}

impl<S: Sink> ser::SerializeSeq for SeqBuilder<'_, S> {
    type Ok = S::Value;
    type Error = JsError;
    fn serialize_element<T: Serialize + ?Sized>(&mut self, value: &T) -> JsResult<()> {
        self.push(value)
    }
    fn end(self) -> JsResult<S::Value> {
        self.finish()
    }
}

impl<S: Sink> ser::SerializeTuple for SeqBuilder<'_, S> {
    type Ok = S::Value;
    type Error = JsError;
    fn serialize_element<T: Serialize + ?Sized>(&mut self, value: &T) -> JsResult<()> {
        self.push(value)
    }
    fn end(self) -> JsResult<S::Value> {
        self.finish()
    }
}

impl<S: Sink> ser::SerializeTupleStruct for SeqBuilder<'_, S> {
    type Ok = S::Value;
    type Error = JsError;
    fn serialize_field<T: Serialize + ?Sized>(&mut self, value: &T) -> JsResult<()> {
        self.push(value)
    }
    fn end(self) -> JsResult<S::Value> {
        self.finish()
    }
}

impl<S: Sink> ser::SerializeTupleVariant for SeqBuilder<'_, S> {
    type Ok = S::Value;
    type Error = JsError;
    fn serialize_field<T: Serialize + ?Sized>(&mut self, value: &T) -> JsResult<()> {
        self.push(value)
    }
    fn end(self) -> JsResult<S::Value> {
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
    fn value<T: Serialize + ?Sized>(&mut self, value: &T) -> JsResult<S::Value> {
        value.serialize(SinkSerializer {
            sink: &mut *self.sink,
            bigint: false,
        })
    }

    fn finish(self) -> JsResult<S::Value> {
        let object = self.sink.object(self.entries).map_err(sink_error)?;
        match self.variant {
            Some(variant) => SinkSerializer::wrap(self.sink, variant, object),
            None => Ok(object),
        }
    }
}

impl<S: Sink> ser::SerializeMap for MapBuilder<'_, S> {
    type Ok = S::Value;
    type Error = JsError;
    fn serialize_key<T: Serialize + ?Sized>(&mut self, key: &T) -> JsResult<()> {
        self.key = Some(key.serialize(KeySerializer {
            sink: &mut *self.sink,
        })?);
        Ok(())
    }
    fn serialize_value<T: Serialize + ?Sized>(&mut self, value: &T) -> JsResult<()> {
        let key = self
            .key
            .take()
            .ok_or_else(|| JsError::Message("A map value was written before its key".into()))?;
        let value = self.value(value)?;
        self.entries.push((key, value));
        Ok(())
    }
    fn end(self) -> JsResult<S::Value> {
        self.finish()
    }
}

impl<S: Sink> ser::SerializeStruct for MapBuilder<'_, S> {
    type Ok = S::Value;
    type Error = JsError;
    fn serialize_field<T: Serialize + ?Sized>(
        &mut self,
        name: &'static str,
        value: &T,
    ) -> JsResult<()> {
        let key = self.sink.key(name, false).map_err(sink_error)?;
        let value = self.value(value)?;
        self.entries.push((key, value));
        Ok(())
    }
    fn end(self) -> JsResult<S::Value> {
        self.finish()
    }
}

impl<S: Sink> ser::SerializeStructVariant for MapBuilder<'_, S> {
    type Ok = S::Value;
    type Error = JsError;
    fn serialize_field<T: Serialize + ?Sized>(
        &mut self,
        name: &'static str,
        value: &T,
    ) -> JsResult<()> {
        ser::SerializeStruct::serialize_field(self, name, value)
    }
    fn end(self) -> JsResult<S::Value> {
        self.finish()
    }
}

/// An object key: a string, or a number written as `JSON.stringify` keys it.
struct KeySerializer<'s, S> {
    sink: &'s mut S,
}

impl<S: Sink> KeySerializer<'_, S> {
    fn key(self, s: &str) -> JsResult<S::Key> {
        self.sink.key(s, false).map_err(sink_error)
    }
}

fn key_error<T>() -> JsResult<T> {
    Err(JsError::Message(
        "An object key must be a string or a number".into(),
    ))
}

impl<S: Sink> ser::Serializer for KeySerializer<'_, S> {
    type Ok = S::Key;
    type Error = JsError;
    type SerializeSeq = ser::Impossible<S::Key, JsError>;
    type SerializeTuple = ser::Impossible<S::Key, JsError>;
    type SerializeTupleStruct = ser::Impossible<S::Key, JsError>;
    type SerializeTupleVariant = ser::Impossible<S::Key, JsError>;
    type SerializeMap = ser::Impossible<S::Key, JsError>;
    type SerializeStruct = ser::Impossible<S::Key, JsError>;
    type SerializeStructVariant = ser::Impossible<S::Key, JsError>;

    fn serialize_str(self, s: &str) -> JsResult<S::Key> {
        self.key(s)
    }
    fn serialize_char(self, c: char) -> JsResult<S::Key> {
        self.key(c.encode_utf8(&mut [0; 4]))
    }
    fn serialize_unit_variant(
        self,
        _name: &'static str,
        _index: u32,
        variant: &'static str,
    ) -> JsResult<S::Key> {
        self.key(variant)
    }
    fn serialize_newtype_struct<T: Serialize + ?Sized>(
        self,
        _name: &'static str,
        value: &T,
    ) -> JsResult<S::Key> {
        value.serialize(self)
    }
    fn serialize_bool(self, b: bool) -> JsResult<S::Key> {
        self.key(if b { "true" } else { "false" })
    }
    fn serialize_i8(self, n: i8) -> JsResult<S::Key> {
        self.key(&n.to_string())
    }
    fn serialize_i16(self, n: i16) -> JsResult<S::Key> {
        self.key(&n.to_string())
    }
    fn serialize_i32(self, n: i32) -> JsResult<S::Key> {
        self.key(&n.to_string())
    }
    fn serialize_i64(self, n: i64) -> JsResult<S::Key> {
        self.key(&n.to_string())
    }
    fn serialize_u8(self, n: u8) -> JsResult<S::Key> {
        self.key(&n.to_string())
    }
    fn serialize_u16(self, n: u16) -> JsResult<S::Key> {
        self.key(&n.to_string())
    }
    fn serialize_u32(self, n: u32) -> JsResult<S::Key> {
        self.key(&n.to_string())
    }
    fn serialize_u64(self, n: u64) -> JsResult<S::Key> {
        self.key(&n.to_string())
    }
    fn serialize_f32(self, n: f32) -> JsResult<S::Key> {
        self.key(&n.to_string())
    }
    fn serialize_f64(self, n: f64) -> JsResult<S::Key> {
        self.key(&n.to_string())
    }
    fn serialize_bytes(self, _: &[u8]) -> JsResult<S::Key> {
        key_error()
    }
    fn serialize_none(self) -> JsResult<S::Key> {
        key_error()
    }
    fn serialize_some<T: Serialize + ?Sized>(self, value: &T) -> JsResult<S::Key> {
        value.serialize(self)
    }
    fn serialize_unit(self) -> JsResult<S::Key> {
        key_error()
    }
    fn serialize_unit_struct(self, _: &'static str) -> JsResult<S::Key> {
        key_error()
    }
    fn serialize_newtype_variant<T: Serialize + ?Sized>(
        self,
        _: &'static str,
        _: u32,
        _: &'static str,
        _: &T,
    ) -> JsResult<S::Key> {
        key_error()
    }
    fn serialize_seq(self, _: Option<usize>) -> JsResult<Self::SerializeSeq> {
        key_error()
    }
    fn serialize_tuple(self, _: usize) -> JsResult<Self::SerializeTuple> {
        key_error()
    }
    fn serialize_tuple_struct(
        self,
        _: &'static str,
        _: usize,
    ) -> JsResult<Self::SerializeTupleStruct> {
        key_error()
    }
    fn serialize_tuple_variant(
        self,
        _: &'static str,
        _: u32,
        _: &'static str,
        _: usize,
    ) -> JsResult<Self::SerializeTupleVariant> {
        key_error()
    }
    fn serialize_map(self, _: Option<usize>) -> JsResult<Self::SerializeMap> {
        key_error()
    }
    fn serialize_struct(self, _: &'static str, _: usize) -> JsResult<Self::SerializeStruct> {
        key_error()
    }
    fn serialize_struct_variant(
        self,
        _: &'static str,
        _: u32,
        _: &'static str,
        _: usize,
    ) -> JsResult<Self::SerializeStructVariant> {
        key_error()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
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
