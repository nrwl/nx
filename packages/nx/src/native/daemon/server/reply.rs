//! Replies to the native client, which reads only MessagePack.

use serde::Serialize;

use crate::ipc::message_pack;

pub fn encode<T: Serialize + ?Sized>(value: &T) -> anyhow::Result<Vec<u8>> {
    message_pack::encode(value).map_err(|e| anyhow::anyhow!(e.to_string()))
}

/// The reply a client reads as a failed request: an error's own properties,
/// beside the graph fields every daemon error reply carries.
pub fn error(description: &str, message: &str) -> Vec<u8> {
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
    encode(&reply).expect("an error reply serializes")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ipc::framing::{Format, deserialize, format_of};
    use crate::ipc::value::DaemonValue;

    #[test]
    fn an_error_reply_has_a_truthy_error_and_null_graph_fields() {
        let bytes = error("[GLOB]", "bad glob");
        assert_eq!(format_of(&bytes), Format::MessagePack);
        let reply: DaemonValue = deserialize(&bytes, None).unwrap();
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
