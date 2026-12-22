use serde::de::DeserializeOwned;
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use std::marker::PhantomData;

use super::message_pack::Error;
use super::serde_value::{from_value, to_value};
use super::value::DaemonValue;

/// A `T` as its author wrote it. Key order survives, which decides how a
/// `"..."` spread merges, and so does a value `T` cannot hold: what that
/// means is up to `T` when it is read.
#[derive(Debug, Clone, PartialEq)]
pub struct Relayed<T> {
    value: DaemonValue,
    kind: PhantomData<fn() -> T>,
}

impl<T> From<DaemonValue> for Relayed<T> {
    fn from(value: DaemonValue) -> Self {
        Self {
            value,
            kind: PhantomData,
        }
    }
}

impl<T> Default for Relayed<T> {
    fn default() -> Self {
        DaemonValue::Object(Default::default()).into()
    }
}

impl<T> Relayed<T> {
    pub fn raw(&self) -> &DaemonValue {
        &self.value
    }
}

impl<T: Serialize> Relayed<T> {
    pub fn of(value: &T) -> Result<Self, Error> {
        to_value(value)
            .map(Self::from)
            .map_err(<Error as serde::ser::Error>::custom)
    }
}

impl<T: DeserializeOwned> Relayed<T> {
    pub fn read(&self) -> Result<T, Error> {
        from_value(&self.value).map_err(<Error as serde::de::Error>::custom)
    }
}

impl<T> Serialize for Relayed<T> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        self.value.serialize(serializer)
    }
}

impl<'de, T> Deserialize<'de> for Relayed<T> {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        DaemonValue::deserialize(deserializer).map(Self::from)
    }
}
