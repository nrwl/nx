//! Reads a response's top-level `type` and `error` while the response itself
//! is deserialized, so a typed request parses each frame once. Only the
//! top-level map is watched; everything below it goes to the inner
//! deserializer untouched.

use serde::de::value::{BorrowedStrDeserializer, StringDeserializer};
use serde::de::{self, DeserializeSeed, Deserializer, MapAccess, Visitor};
use serde_json::Value;
use std::borrow::Cow;
use std::fmt;
use std::marker::PhantomData;

/// What the top-level map held under `type` and `error`.
#[derive(Default)]
pub struct Tap {
    pub kind: Option<Value>,
    pub error: Option<Value>,
}

pub struct TapSeed<'t, T> {
    tap: &'t mut Tap,
    target: PhantomData<T>,
}

impl<'t, T> TapSeed<'t, T> {
    pub fn new(tap: &'t mut Tap) -> Self {
        Self {
            tap,
            target: PhantomData,
        }
    }
}

impl<'de, T: de::Deserialize<'de>> DeserializeSeed<'de> for TapSeed<'_, T> {
    type Value = T;

    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<T, D::Error> {
        T::deserialize(Tapped {
            inner: deserializer,
            tap: self.tap,
        })
    }
}

struct Tapped<'t, D> {
    inner: D,
    tap: &'t mut Tap,
}

macro_rules! forward {
    ($($method:ident($($arg:ident: $ty:ty),*)),* $(,)?) => {
        $(
            fn $method<V: Visitor<'de>>(self, $($arg: $ty,)* visitor: V) -> Result<V::Value, D::Error> {
                self.inner.$method($($arg,)* TapVisitor { inner: visitor, tap: self.tap })
            }
        )*
    };
}

impl<'de, D: Deserializer<'de>> Deserializer<'de> for Tapped<'_, D> {
    type Error = D::Error;

    forward! {
        deserialize_any(),
        deserialize_bool(),
        deserialize_i8(),
        deserialize_i16(),
        deserialize_i32(),
        deserialize_i64(),
        deserialize_i128(),
        deserialize_u8(),
        deserialize_u16(),
        deserialize_u32(),
        deserialize_u64(),
        deserialize_u128(),
        deserialize_f32(),
        deserialize_f64(),
        deserialize_char(),
        deserialize_str(),
        deserialize_string(),
        deserialize_bytes(),
        deserialize_byte_buf(),
        deserialize_option(),
        deserialize_unit(),
        deserialize_unit_struct(name: &'static str),
        deserialize_newtype_struct(name: &'static str),
        deserialize_seq(),
        deserialize_tuple(len: usize),
        deserialize_tuple_struct(name: &'static str, len: usize),
        deserialize_map(),
        deserialize_struct(name: &'static str, fields: &'static [&'static str]),
        deserialize_enum(name: &'static str, variants: &'static [&'static str]),
        deserialize_identifier(),
        deserialize_ignored_any(),
    }

    fn is_human_readable(&self) -> bool {
        self.inner.is_human_readable()
    }
}

struct TapVisitor<'t, V> {
    inner: V,
    tap: &'t mut Tap,
}

macro_rules! pass {
    ($($method:ident($ty:ty)),* $(,)?) => {
        $(
            fn $method<E: de::Error>(self, v: $ty) -> Result<V::Value, E> {
                self.inner.$method(v)
            }
        )*
    };
}

impl<'de, V: Visitor<'de>> Visitor<'de> for TapVisitor<'_, V> {
    type Value = V::Value;

    fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
        self.inner.expecting(f)
    }

    pass! {
        visit_bool(bool),
        visit_i8(i8),
        visit_i16(i16),
        visit_i32(i32),
        visit_i64(i64),
        visit_i128(i128),
        visit_u8(u8),
        visit_u16(u16),
        visit_u32(u32),
        visit_u64(u64),
        visit_u128(u128),
        visit_f32(f32),
        visit_f64(f64),
        visit_char(char),
        visit_str(&str),
        visit_borrowed_str(&'de str),
        visit_string(String),
        visit_bytes(&[u8]),
        visit_borrowed_bytes(&'de [u8]),
        visit_byte_buf(Vec<u8>),
    }

    fn visit_none<E: de::Error>(self) -> Result<V::Value, E> {
        self.inner.visit_none()
    }

    fn visit_unit<E: de::Error>(self) -> Result<V::Value, E> {
        self.inner.visit_unit()
    }

    fn visit_some<D: Deserializer<'de>>(self, deserializer: D) -> Result<V::Value, D::Error> {
        self.inner.visit_some(Tapped {
            inner: deserializer,
            tap: self.tap,
        })
    }

    fn visit_newtype_struct<D: Deserializer<'de>>(
        self,
        deserializer: D,
    ) -> Result<V::Value, D::Error> {
        self.inner.visit_newtype_struct(Tapped {
            inner: deserializer,
            tap: self.tap,
        })
    }

    fn visit_seq<A: de::SeqAccess<'de>>(self, seq: A) -> Result<V::Value, A::Error> {
        self.inner.visit_seq(seq)
    }

    fn visit_map<A: MapAccess<'de>>(self, map: A) -> Result<V::Value, A::Error> {
        self.inner.visit_map(TapMap {
            inner: map,
            tap: self.tap,
            watched: None,
        })
    }

    fn visit_enum<A: de::EnumAccess<'de>>(self, data: A) -> Result<V::Value, A::Error> {
        self.inner.visit_enum(data)
    }
}

#[derive(Clone, Copy)]
enum Watched {
    Kind,
    Error,
}

struct TapMap<'t, A> {
    inner: A,
    tap: &'t mut Tap,
    /// The field whose value comes next, when it is one the tap records.
    watched: Option<Watched>,
}

impl<'de, A: MapAccess<'de>> MapAccess<'de> for TapMap<'_, A> {
    type Error = A::Error;

    fn next_key_seed<K: DeserializeSeed<'de>>(
        &mut self,
        seed: K,
    ) -> Result<Option<K::Value>, A::Error> {
        let Some(Key(key)) = self.inner.next_key::<Key<'de>>()? else {
            return Ok(None);
        };
        self.watched = match key.as_ref() {
            "type" => Some(Watched::Kind),
            "error" => Some(Watched::Error),
            _ => None,
        };
        match key {
            Cow::Borrowed(key) => seed.deserialize(BorrowedStrDeserializer::new(key)),
            Cow::Owned(key) => seed.deserialize(StringDeserializer::new(key)),
        }
        .map(Some)
    }

    fn next_value_seed<S: DeserializeSeed<'de>>(&mut self, seed: S) -> Result<S::Value, A::Error> {
        let Some(watched) = self.watched.take() else {
            return self.inner.next_value_seed(seed);
        };
        let value: Value = self.inner.next_value()?;
        let slot = match watched {
            Watched::Kind => &mut self.tap.kind,
            Watched::Error => &mut self.tap.error,
        };
        *slot = Some(value.clone());
        seed.deserialize(value).map_err(de::Error::custom)
    }

    fn size_hint(&self) -> Option<usize> {
        self.inner.size_hint()
    }
}

/// A key, borrowed from the payload when the format allows.
struct Key<'de>(Cow<'de, str>);

impl<'de> de::Deserialize<'de> for Key<'de> {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        deserializer.deserialize_str(KeyVisitor)
    }
}

struct KeyVisitor;

impl<'de> Visitor<'de> for KeyVisitor {
    type Value = Key<'de>;

    fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str("a string key")
    }

    fn visit_borrowed_str<E: de::Error>(self, s: &'de str) -> Result<Key<'de>, E> {
        Ok(Key(Cow::Borrowed(s)))
    }

    fn visit_str<E: de::Error>(self, s: &str) -> Result<Key<'de>, E> {
        Ok(Key(Cow::Owned(s.to_owned())))
    }

    fn visit_string<E: de::Error>(self, s: String) -> Result<Key<'de>, E> {
        Ok(Key(Cow::Owned(s)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::native::daemon::framing::deserialize_seed;
    use crate::native::daemon::message_pack::encode;
    use crate::native::daemon::value::DaemonValue;
    use std::collections::HashMap;

    fn tapped<T: de::DeserializeOwned>(
        payload: &[u8],
    ) -> (crate::native::daemon::error::Result<T>, Tap) {
        let mut tap = Tap::default();
        let value = deserialize_seed(payload, TapSeed::<T>::new(&mut tap));
        (value, tap)
    }

    fn both_formats(json: &str) -> [Vec<u8>; 2] {
        let value: DaemonValue = serde_json::from_str(json).unwrap();
        [json.as_bytes().to_vec(), encode(&value).unwrap()]
    }

    #[test]
    fn records_type_and_error_while_the_target_reads_everything() {
        for payload in both_formats(r#"{"type":"EMIT_LOG","error":{"message":"boom"},"a":1}"#) {
            let (value, tap) = tapped::<HashMap<String, Value>>(&payload);
            let value = value.unwrap();
            assert_eq!(value.len(), 3);
            assert_eq!(value["type"], "EMIT_LOG");
            assert_eq!(tap.kind, Some(Value::from("EMIT_LOG")));
            assert_eq!(tap.error, Some(serde_json::json!({ "message": "boom" })));
        }
    }

    #[test]
    fn records_fields_a_typed_target_ignores() {
        #[derive(serde::Deserialize)]
        struct Target {
            a: u32,
        }
        for payload in both_formats(r#"{"a":1,"error":"boom"}"#) {
            let (value, tap) = tapped::<Target>(&payload);
            assert_eq!(value.unwrap().a, 1);
            assert_eq!(tap.error, Some(Value::from("boom")));
        }
    }

    #[test]
    fn watches_only_the_top_level() {
        for payload in both_formats(r#"{"nested":{"type":"EMIT_LOG","error":"x"}}"#) {
            let (value, tap) = tapped::<DaemonValue>(&payload);
            assert!(value.is_ok());
            assert!(tap.kind.is_none() && tap.error.is_none());
        }
    }

    #[test]
    fn leaves_non_map_responses_alone() {
        for payload in both_formats(r#"["a","b"]"#) {
            let (value, tap) = tapped::<Vec<String>>(&payload);
            assert_eq!(value.unwrap(), ["a", "b"]);
            assert!(tap.kind.is_none() && tap.error.is_none());
        }
    }
}
