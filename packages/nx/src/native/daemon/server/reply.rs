//! Replies in the format the client wrote, as `handleResult` and
//! `respondWithError` do.

use serde::Serialize;

use crate::ipc::framing::Format;
use crate::ipc::message_pack;

pub fn encode<T: Serialize + ?Sized>(value: &T, format: Format) -> anyhow::Result<Vec<u8>> {
    match format {
        Format::MessagePack => {
            message_pack::encode(value).map_err(|e| anyhow::anyhow!(e.to_string()))
        }
        Format::Json | Format::V8 => Ok(serde_json::to_vec(value)?),
    }
}

/// The reply a client reads as a failed request: an error's own properties,
/// beside the graph fields every daemon error reply carries.
pub fn error(description: &str, message: &str, format: Format) -> Vec<u8> {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct SerializableError<'a> {
        stack: String,
        message: &'a str,
    }

    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct ErrorReply<'a> {
        error: SerializableError<'a>,
        project_graph: (),
        source_maps: (),
    }

    let reply = ErrorReply {
        error: SerializableError {
            stack: format!("Error: {message}\n    at {description} (nx daemon)"),
            message,
        },
        project_graph: (),
        source_maps: (),
    };
    encode(&reply, format)
        .unwrap_or_else(|_| serde_json::to_vec(&reply).expect("an error reply serializes to JSON"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ipc::framing::deserialize;
    use crate::ipc::value::DaemonValue;

    #[test]
    fn an_error_reply_has_a_truthy_error_and_null_graph_fields() {
        for format in [Format::Json, Format::MessagePack] {
            let reply: DaemonValue =
                deserialize(&error("[GLOB]", "bad glob", format), None).unwrap();
            let DaemonValue::Object(fields) = reply else {
                panic!("not a map")
            };
            let DaemonValue::Object(error) = &fields["error"] else {
                panic!("no error")
            };
            assert_eq!(error["message"], DaemonValue::String("bad glob".into()));
            assert_eq!(fields["projectGraph"], DaemonValue::Null);
            assert_eq!(fields["sourceMaps"], DaemonValue::Null);
        }
    }
}
