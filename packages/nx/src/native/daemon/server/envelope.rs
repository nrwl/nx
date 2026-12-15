//! The fields every client message carries beside its own: the type, the
//! workspace it is meant for, and (on a client's first message) its env.

use std::collections::HashMap;
use std::fmt;

use serde::de::{self, IgnoredAny, MapAccess, Visitor};
use serde::{Deserialize, Deserializer};

#[derive(Debug, Default, PartialEq)]
pub struct Envelope {
    pub kind: Option<String>,
    pub workspace_root: Option<String>,
    pub env: Option<HashMap<String, String>>,
}

/// Reads keys last-wins: the native client appends the envelope's keys to a
/// message map, so a key can appear twice.
impl<'de> Deserialize<'de> for Envelope {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct EnvelopeVisitor;

        impl<'de> Visitor<'de> for EnvelopeVisitor {
            type Value = Envelope;

            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
                f.write_str("a daemon message map")
            }

            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Envelope, A::Error> {
                let mut envelope = Envelope::default();
                while let Some(key) = map.next_key::<String>()? {
                    match key.as_str() {
                        "type" => envelope.kind = map.next_value()?,
                        "workspaceRoot" => envelope.workspace_root = map.next_value()?,
                        "env" => {
                            envelope.env = map
                                .next_value::<Option<HashMap<String, EnvValue>>>()?
                                .map(|env| {
                                    env.into_iter()
                                        .filter_map(|(k, v)| v.0.map(|v| (k, v)))
                                        .collect()
                                })
                        }
                        _ => {
                            map.next_value::<IgnoredAny>()?;
                        }
                    }
                }
                Ok(envelope)
            }
        }

        deserializer.deserialize_map(EnvelopeVisitor)
    }
}

/// `process.env` holds strings, but a value JS set to `undefined` arrives as
/// null and means unset.
struct EnvValue(Option<String>);

impl<'de> Deserialize<'de> for EnvValue {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        Option::<String>::deserialize(deserializer)
            .map(EnvValue)
            .map_err(de::Error::custom)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ipc::framing::deserialize;

    #[test]
    fn reads_the_envelope_and_skips_the_rest() {
        let envelope: Envelope = deserialize(
            br#"{"type":"GLOB","globs":["**"],"workspaceRoot":"/ws","env":{"A":"1","B":null}}"#,
            None,
        )
        .unwrap();
        assert_eq!(
            envelope,
            Envelope {
                kind: Some("GLOB".into()),
                workspace_root: Some("/ws".into()),
                env: Some([("A".to_string(), "1".to_string())].into()),
            }
        );
    }

    #[test]
    fn a_repeated_key_reads_last_wins() {
        let envelope: Envelope = deserialize(
            br#"{"type":"PING","workspaceRoot":"/old","workspaceRoot":"/new"}"#,
            None,
        )
        .unwrap();
        assert_eq!(envelope.workspace_root.as_deref(), Some("/new"));
    }
}
