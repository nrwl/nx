use serde::de::DeserializeOwned;
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use std::marker::PhantomData;

use super::message_pack::{self, Error};
use super::value::DaemonValue;

/// A `T` as its author wrote it. Key order survives, which decides how a
/// `"..."` spread merges, and so does a value `T` cannot hold: only reading
/// it as a `T` fails.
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
        let bytes = message_pack::encode(value)?;
        message_pack::deserialize::<DaemonValue>(&bytes, None).map(Self::from)
    }
}

impl<T: DeserializeOwned> Relayed<T> {
    pub fn read(&self) -> Result<T, Error> {
        message_pack::deserialize(&message_pack::encode(&self.value)?, None)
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::native::config::nx_json::NxJsonConfiguration;
    use crate::native::config::project::ProjectConfiguration;

    #[test]
    fn keeps_what_the_type_would_reorder_or_refuse() {
        for json in [
            r#"{"root":"a","targets":{"build":{"...":true,"cache":false}}}"#,
            r#"{"targets":{"build":{"cache":false,"...":true}},"root":"a"}"#,
            r#"{"root":7,"targets":{"b":{"inputs":[{"fileset":"a","note":1}]}}}"#,
        ] {
            let project: Relayed<ProjectConfiguration> = serde_json::from_str(json).unwrap();
            assert_eq!(serde_json::to_string(&project).unwrap(), json);
        }
    }

    #[test]
    fn reads_as_its_type() {
        let project: Relayed<ProjectConfiguration> =
            serde_json::from_str(r#"{"root":"a","targets":{"z":{"cache":true},"b":{}}}"#).unwrap();
        let typed = project.read().unwrap();
        assert_eq!(typed.root, "a");
        assert_eq!(typed.targets.as_ref().unwrap()["z"].cache, Some(true));
        assert_eq!(
            typed.targets.as_ref().unwrap().keys().collect::<Vec<_>>(),
            ["z", "b"]
        );
        assert_eq!(Relayed::of(&typed).unwrap().read().unwrap(), typed);

        let off_type: Relayed<NxJsonConfiguration> =
            serde_json::from_str(r#"{"defaultBase":1}"#).unwrap();
        assert!(off_type.read().is_err());
    }
}
