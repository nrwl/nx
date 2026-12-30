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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::native::config::nx_json::NxJsonConfiguration;
    use crate::native::config::project::ProjectConfiguration;
    use crate::native::ipc::message_pack;
    use crate::native::plugins::public_api::CreateNodesResult;
    use crate::native::project_graph::ProjectGraph;
    use serde_json::json;

    fn encoded<T: Serialize>(value: &T) -> DaemonValue {
        message_pack::deserialize(&message_pack::encode(value).unwrap(), None).unwrap()
    }

    fn decoded<T: DeserializeOwned>(value: &DaemonValue) -> Result<T, Error> {
        message_pack::deserialize(&message_pack::encode(value).unwrap(), None)
    }

    fn agrees_with_message_pack<T>(json: serde_json::Value)
    where
        T: Serialize + DeserializeOwned + PartialEq + std::fmt::Debug,
    {
        let relayed: Relayed<T> = serde_json::from_value(json.clone()).unwrap();
        let typed = decoded::<T>(relayed.raw()).unwrap();
        assert_eq!(relayed.read().unwrap(), typed, "read {json}");
        assert_eq!(
            *Relayed::of(&typed).unwrap().raw(),
            encoded(&typed),
            "of {json}"
        );
    }

    #[test]
    fn converts_in_memory_as_message_pack_would() {
        agrees_with_message_pack::<ProjectConfiguration>(json!({
            "root": "a",
            "name": null,
            "tags": ["x"],
            "targets": {
                "z": { "...": true, "cache": true, "options": { "n": 3, "f": 1.5, "neg": -2, "big": 9007199254740993u64 } },
                "b": { "dependsOn": ["^build", { "target": "t", "params": "forward" }], "readyWhen": { "port": 4200 } }
            },
            "metadata": { "technologies": ["rust"], "extra": { "deep": [null, true] } }
        }));
        agrees_with_message_pack::<NxJsonConfiguration>(json!({
            "maxCacheSize": 0, "plugins": ["a", { "plugin": "b", "options": { "o": 1 } }]
        }));
        agrees_with_message_pack::<CreateNodesResult>(json!({
            "projects": { "a": { "root": "a", "targets": { "t": { "executor": "x" } } } },
            "externalNodes": { "npm:x": { "type": "npm", "name": "npm:x", "data": { "version": "1", "packageName": "x" } } }
        }));
        agrees_with_message_pack::<ProjectGraph>(json!({
            "nodes": { "a": { "type": "lib", "name": "a", "data": { "root": "a" } } },
            "dependencies": { "a": [{ "type": "static", "source": "a", "target": "b" }] }
        }));
    }

    fn reads_as_message_pack_would<T>(value: DaemonValue)
    where
        T: DeserializeOwned + PartialEq + std::fmt::Debug,
    {
        let in_memory = Relayed::<T>::from(value.clone()).read().ok();
        assert_eq!(in_memory, decoded::<T>(&value).ok(), "read {value:?}");
    }

    #[test]
    fn reads_a_bigint_as_message_pack_would() {
        let object = |entries: Vec<(&str, DaemonValue)>| {
            DaemonValue::Object(entries.into_iter().map(|(k, v)| (k.into(), v)).collect())
        };
        for words in [vec![5], vec![0, 1]] {
            for negative in [false, true] {
                let big = DaemonValue::BigInt {
                    negative,
                    words: words.clone(),
                };
                reads_as_message_pack_would::<DaemonValue>(big.clone());
                reads_as_message_pack_would::<String>(big.clone());
                reads_as_message_pack_would::<NxJsonConfiguration>(object(vec![(
                    "parallel",
                    big.clone(),
                )]));
                reads_as_message_pack_would::<ProjectConfiguration>(object(vec![
                    ("root", DaemonValue::String("a".into())),
                    (
                        "targets",
                        object(vec![(
                            "t",
                            object(vec![("options", object(vec![("n", big)]))]),
                        )]),
                    ),
                ]));
            }
        }
    }

    #[test]
    fn refuses_an_off_type_value_as_message_pack_would() {
        let off_type: Relayed<NxJsonConfiguration> =
            serde_json::from_value(json!({ "plugins": 1 })).unwrap();
        assert!(decoded::<NxJsonConfiguration>(off_type.raw()).is_err());
        assert!(off_type.read().is_err());
    }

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
            serde_json::from_str(r#"{"plugins":1}"#).unwrap();
        assert!(off_type.read().is_err());
    }
}
