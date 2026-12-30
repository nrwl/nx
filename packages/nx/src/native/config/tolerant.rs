//! Reads config objects the way the TS merge holds them: a value its key's
//! type cannot hold stays, as authored, in the object's `rest`. A key is
//! either typed or in `rest`, never both.

use indexmap::IndexMap;
use serde::de::DeserializeOwned;

use crate::native::ipc::serde_value::from_value;
use crate::native::ipc::value::DaemonValue;
use crate::native::project_graph::configuration::value::spread_entries;

pub type Object = IndexMap<String, DaemonValue>;

/// A type read from an authored value, which is handed back when it does not fit.
pub trait FromAuthored: Sized {
    fn from_authored(value: DaemonValue) -> Result<Self, DaemonValue>;
}

impl FromAuthored for DaemonValue {
    fn from_authored(value: DaemonValue) -> Result<Self, DaemonValue> {
        Ok(value)
    }
}

impl FromAuthored for String {
    fn from_authored(value: DaemonValue) -> Result<Self, DaemonValue> {
        match value {
            DaemonValue::String(text) => Ok(text),
            value => Err(value),
        }
    }
}

impl FromAuthored for bool {
    fn from_authored(value: DaemonValue) -> Result<Self, DaemonValue> {
        match value {
            DaemonValue::Bool(b) => Ok(b),
            value => Err(value),
        }
    }
}

/// An array gives its indexes, as `Object.keys` does.
impl FromAuthored for Object {
    fn from_authored(value: DaemonValue) -> Result<Self, DaemonValue> {
        match value {
            DaemonValue::Object(_) | DaemonValue::Array(_) => Ok(spread_object(value)),
            value => Err(value),
        }
    }
}

/// `{ ...value }`, so an array or a string gives its indexes.
pub fn spread_object(value: DaemonValue) -> Object {
    match value {
        DaemonValue::Object(object) => object,
        value => spread_entries(&value).into_iter().collect(),
    }
}

impl<T: FromAuthored> FromAuthored for Box<T> {
    fn from_authored(value: DaemonValue) -> Result<Self, DaemonValue> {
        T::from_authored(value).map(Box::new)
    }
}

pub fn from_authored_by_serde<T: DeserializeOwned>(value: DaemonValue) -> Result<T, DaemonValue> {
    from_value(&value).map_err(|_| value)
}

/// Reads a list whose strings become items through `from_string`, moving them.
pub fn list_from_authored<T: DeserializeOwned>(
    value: DaemonValue,
    from_string: fn(String) -> T,
) -> Result<Vec<T>, DaemonValue> {
    let items = match value {
        DaemonValue::Array(items) => items,
        value => return Err(value),
    };
    let mut objects = Vec::new();
    for item in &items {
        if !matches!(item, DaemonValue::String(_)) {
            match from_value(item) {
                Ok(object) => objects.push(object),
                Err(_) => return Err(DaemonValue::Array(items)),
            }
        }
    }
    let mut objects = objects.into_iter();
    Ok(items
        .into_iter()
        .filter_map(|item| match item {
            DaemonValue::String(text) => Some(from_string(text)),
            _ => objects.next(),
        })
        .collect())
}

/// Sets `slot`, or keeps the value in `rest` when `slot`'s type cannot hold it.
pub fn place<T: FromAuthored>(
    slot: &mut Option<T>,
    key: &str,
    value: DaemonValue,
    rest: &mut Object,
) {
    match T::from_authored(value) {
        Ok(value) => *slot = Some(value),
        Err(value) => {
            rest.insert(key.to_string(), value);
        }
    }
}

/// [`place`] for a type read by serde.
pub fn place_by_serde<T: DeserializeOwned>(
    slot: &mut Option<T>,
    key: &str,
    value: DaemonValue,
    rest: &mut Object,
) {
    match from_authored_by_serde(value) {
        Ok(value) => *slot = Some(value),
        Err(value) => {
            rest.insert(key.to_string(), value);
        }
    }
}

/// An object type whose off-type values are kept in its `rest`.
pub trait TolerantObject: Sized {
    const DECLARED: &'static [&'static str];

    fn from_object(object: Object) -> Self;
    fn rest(&self) -> &Object;

    /// Whether some declared key holds a value its type cannot.
    fn holds_off_type(&self) -> bool {
        let rest = self.rest();
        !rest.is_empty() && Self::DECLARED.iter().any(|key| rest.contains_key(*key))
    }
}

macro_rules! authored_by_serde {
    ($($type:ty),+ $(,)?) => {
        $(impl FromAuthored for $type {
            fn from_authored(value: DaemonValue) -> std::result::Result<Self, DaemonValue> {
                from_authored_by_serde(value)
            }
        })+
    };
}

/// Deserializes a [`TolerantObject`], and reads one as a field of another.
macro_rules! tolerant_deserialize {
    ($type:ty) => {
        impl<'de> Deserialize<'de> for $type {
            fn deserialize<D: Deserializer<'de>>(
                deserializer: D,
            ) -> std::result::Result<Self, D::Error> {
                Object::deserialize(deserializer).map(<$type>::from_object)
            }
        }

        impl FromAuthored for $type {
            fn from_authored(value: DaemonValue) -> std::result::Result<Self, DaemonValue> {
                match value {
                    DaemonValue::Object(object) => Ok(<$type>::from_object(object)),
                    value => Err(value),
                }
            }
        }
    };
}

/// Implements [`TolerantObject`] for a struct of `Option` fields and a `rest`.
/// The struct literal is exhaustive, so a new field has to be listed.
macro_rules! tolerant_object {
    ($type:ty, $place:ident, { $($field:ident: $key:literal),+ $(,)? }) => {
        impl TolerantObject for $type {
            const DECLARED: &'static [&'static str] = &[$($key),+];

            fn from_object(object: Object) -> Self {
                $(let mut $field = None;)+
                let mut rest = Object::new();
                for (key, value) in object {
                    match key.as_str() {
                        $($key => $place(&mut $field, $key, value, &mut rest),)+
                        _ => {
                            rest.insert(key, value);
                        }
                    }
                }
                Self { $($field,)+ rest }
            }

            fn rest(&self) -> &Object {
                &self.rest
            }
        }
    };
}

pub(crate) use {authored_by_serde, tolerant_deserialize, tolerant_object};
