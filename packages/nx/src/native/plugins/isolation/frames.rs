//! Reading what a worker sends: hook results, decoded in one pass where
//! they can be, and logs.

use serde::de::IgnoredAny;

use super::error::{Failure, IsolatedPluginClientError};
use super::lifecycle::PluginHook;
use super::messages::{EMIT_LOG, HookOutcome, PluginWorkerLoadResult, ResultFrame, is_result_type};
use super::worker::Answer;
use crate::native::daemon::messages::EmitLog;
use crate::native::ipc::framing::{
    FrameError, describe_head, deserialize, deserialize_seed, foreign_format,
};
use crate::native::ipc::message_pack;
use crate::native::ipc::relayed::Relayed;
use crate::native::ipc::value::DaemonValue;

/// A frame from the worker, as the client acts on it.
pub(super) enum Incoming {
    Result {
        tx: String,
        kind: String,
        answer: Answer,
    },
    Log(EmitLog),
    /// Why the frame could not be read, for the client to print.
    Unreadable(String),
    Ignored,
}

pub(super) fn read_incoming(frame: Vec<u8>, max_message_size: Option<u64>) -> Incoming {
    if let Ok(Some(OnePassFrame::Hook { kind, tx, outcome })) =
        deserialize_seed(&frame, max_message_size, OnePass)
    {
        return Incoming::Result {
            tx,
            kind,
            answer: Answer::Hook(outcome),
        };
    }
    let (kind, tx) = match skim(&frame) {
        Ok(Some(fields)) => fields,
        Ok(None) => return Incoming::Ignored,
        Err(error) => {
            return Incoming::Unreadable(format!(
                "{error}\nReceived: {}",
                describe_head(&frame, 300)
            ));
        }
    };
    if kind == EMIT_LOG {
        return match deserialize::<EmitLog>(&frame, max_message_size) {
            Ok(log) => Incoming::Log(log),
            Err(_) => Incoming::Ignored,
        };
    }
    match tx {
        Some(tx) if is_result_type(&kind) => Incoming::Result {
            tx,
            kind,
            answer: Answer::Frame(frame),
        },
        _ => Incoming::Ignored,
    }
}

/// The client reads only MessagePack, so a frame in another format comes from
/// a worker it cannot talk to.
pub(super) fn require_message_pack(frame: &[u8]) -> Result<(), FrameError> {
    let Some(format) = foreign_format(frame) else {
        return Ok(());
    };
    Err(FrameError::Framing(format!(
        "It sent a {format} message; the native plugin client reads only MessagePack."
    )))
}

/// A frame's top-level `type` and `tx`, or `None` for a frame that is no
/// message at all.
fn skim(frame: &[u8]) -> Result<Option<(String, Option<String>)>, String> {
    let [kind, tx] =
        message_pack::top_level_fields(frame, ["type", "tx"]).map_err(|e| e.to_string())?;
    let string = |field| match field {
        message_pack::Field::String(s) => Some(s),
        _ => None,
    };
    Ok(string(kind).map(|kind| (kind, string(tx))))
}

/// What one pass over a frame read. A hook result whose `type` precedes its
/// `payload`, as the worker writes it, is decoded on the way; anything else
/// is `Other`, and a frame the pass cannot read at all goes to `skim`.
enum OnePassFrame {
    Hook {
        kind: String,
        tx: String,
        outcome: Box<HookOutcome>,
    },
    Other,
}

struct OnePass;

impl<'de> serde::de::DeserializeSeed<'de> for OnePass {
    type Value = Option<OnePassFrame>;

    fn deserialize<D: serde::Deserializer<'de>>(
        self,
        deserializer: D,
    ) -> Result<Self::Value, D::Error> {
        deserializer.deserialize_map(self)
    }
}

impl<'de> serde::de::Visitor<'de> for OnePass {
    type Value = Option<OnePassFrame>;

    fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        f.write_str("a plugin worker message")
    }

    fn visit_map<A: serde::de::MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
        let mut kind: Option<String> = None;
        let mut tx = None;
        let mut outcome = None;
        while let Some(key) = map.next_key::<String>()? {
            match key.as_str() {
                "type" => {
                    kind = map
                        .next_value::<serde_json::Value>()?
                        .as_str()
                        .map(str::to_owned)
                }
                "tx" => {
                    tx = map
                        .next_value::<serde_json::Value>()?
                        .as_str()
                        .map(str::to_owned)
                }
                "payload" if kind.as_deref().is_some_and(is_hook_result_type) => {
                    outcome = Some(Box::new(map.next_value::<HookOutcome>()?));
                }
                _ => {
                    map.next_value::<IgnoredAny>()?;
                }
            }
        }
        Ok(Some(match (kind, tx, outcome) {
            (Some(kind), Some(tx), Some(outcome)) => OnePassFrame::Hook { kind, tx, outcome },
            _ => OnePassFrame::Other,
        }))
    }
}

fn is_hook_result_type(kind: &str) -> bool {
    kind != "loadResult" && is_result_type(kind)
}

pub(super) fn expect_result(sent: &str, kind: &str) -> Result<(), Failure> {
    let expected = format!("{sent}Result");
    if kind == expected {
        Ok(())
    } else {
        Err(
            IsolatedPluginClientError::UnexpectedResult(format!("Expected {expected}, got {kind}"))
                .into(),
        )
    }
}

/// A failed load rejects with the error the worker sent.
pub(super) fn load_result(
    frame: &[u8],
    max_message_size: Option<u64>,
) -> Result<PluginWorkerLoadResult, Failure> {
    let ResultFrame { payload } = deserialize(frame, max_message_size)
        .map_err(|e| Failure::Client(IsolatedPluginClientError::UnexpectedResult(e.to_string())))?;
    if payload.get("success").and_then(DaemonValue::as_bool) == Some(false) {
        return Err(Failure::Worker(
            payload.get("error").cloned().unwrap_or_default(),
        ));
    }
    Relayed::from(payload)
        .read()
        .map_err(|e| IsolatedPluginClientError::UnexpectedResult(e.to_string()).into())
}

pub(super) fn offered_hooks(result: &PluginWorkerLoadResult) -> Vec<PluginHook> {
    [
        (
            result
                .create_nodes_pattern
                .as_ref()
                .is_some_and(|pattern| pattern.raw().is_truthy()),
            PluginHook::CreateNodes,
        ),
        (
            result.has_create_dependencies,
            PluginHook::CreateDependencies,
        ),
        (result.has_create_metadata, PluginHook::CreateMetadata),
        (
            result.has_pre_tasks_execution,
            PluginHook::PreTasksExecution,
        ),
        (
            result.has_post_tasks_execution,
            PluginHook::PostTasksExecution,
        ),
    ]
    .into_iter()
    .filter_map(|(offered, hook)| offered.then_some(hook))
    .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn one_pass(frame: &[u8]) -> Option<OnePassFrame> {
        deserialize_seed(frame, None, OnePass).ok().flatten()
    }

    fn packed(json: &[u8]) -> Vec<u8> {
        let value: DaemonValue = serde_json::from_slice(json).unwrap();
        message_pack::encode(&value).unwrap()
    }

    #[test]
    fn reads_a_hook_result_in_one_pass_when_its_type_comes_first() {
        let frame = packed(
            br#"{"type":"createDependenciesResult","payload":{"success":true,"dependencies":[{"type":"implicit","source":"a","target":"b"}]},"tx":"p:1:createDependencies:3","workspaceRoot":"/"}"#,
        );
        match one_pass(&frame) {
            Some(OnePassFrame::Hook { kind, tx, outcome }) => {
                assert_eq!(kind, "createDependenciesResult");
                assert_eq!(tx, "p:1:createDependencies:3");
                assert_eq!(outcome.dependencies.unwrap().read().unwrap().len(), 1);
            }
            _ => panic!("not read in one pass"),
        }
    }

    #[test]
    fn leaves_other_frames_to_the_skim() {
        for frame in [
            &br#"{"payload":{"success":true},"tx":"t","type":"createNodesResult"}"#[..],
            br#"{"type":"loadResult","payload":{"success":true,"name":"p"},"tx":"t"}"#,
            br#"{"type":"emitLog","level":"warn","message":"m"}"#,
        ] {
            assert!(matches!(
                one_pass(&packed(frame)),
                Some(OnePassFrame::Other)
            ));
        }
        let off_type = packed(
            br#"{"type":"createNodesResult","payload":{"success":true,"result":{}},"tx":"t"}"#,
        );
        assert!(deserialize_seed(&off_type, None, OnePass).is_err());
        assert!(skim(&off_type).unwrap().is_some());
    }

    #[test]
    fn skims_type_and_tx() {
        assert_eq!(
            skim(&packed(
                br#"{"type":"loadResult","payload":{"success":true},"tx":"a:1:load:0"}"#
            )),
            Ok(Some(("loadResult".into(), Some("a:1:load:0".into()))))
        );
    }

    #[test]
    fn a_frame_that_is_not_a_message_is_skipped_and_one_that_does_not_parse_is_an_error() {
        assert_eq!(skim(&packed(b"[1,2]")), Ok(None));
        assert_eq!(skim(&packed(br#"{"tx":"a"}"#)), Ok(None));
        assert!(skim(&[message_pack::MESSAGE_PACK_MARKER, 0x82]).is_err());
    }

    #[test]
    fn refuses_a_frame_that_is_not_message_pack() {
        assert!(require_message_pack(&packed(br#"{"a":1}"#)).is_ok());
        assert_eq!(
            require_message_pack(br#"{"a":1}"#).unwrap_err().to_string(),
            "It sent a JSON message; the native plugin client reads only MessagePack."
        );
    }

    #[test]
    fn a_failed_load_carries_the_workers_error() {
        let frame = packed(
            br#"{"type":"loadResult","payload":{"success":false,"error":{"message":"boom"}}}"#,
        );
        match load_result(&frame, None) {
            Err(Failure::Worker(error)) => {
                assert_eq!(
                    error.get("message").and_then(DaemonValue::as_str),
                    Some("boom")
                )
            }
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn offers_create_nodes_only_for_a_pattern() {
        let mut result = PluginWorkerLoadResult {
            has_post_tasks_execution: true,
            ..Default::default()
        };
        for falsy in [
            DaemonValue::String(String::new()),
            DaemonValue::Bool(false),
            DaemonValue::Number(0.0),
        ] {
            result.create_nodes_pattern = Some(falsy.into());
            assert_eq!(offered_hooks(&result), [PluginHook::PostTasksExecution]);
        }
        result.create_nodes_pattern = Some(DaemonValue::String("**/x".into()).into());
        assert_eq!(
            offered_hooks(&result),
            [PluginHook::CreateNodes, PluginHook::PostTasksExecution]
        );
    }
}
