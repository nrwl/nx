//! `NX_MSG_<length>:<payload>` framing, as `utils/consume-messages-from-socket.ts`
//! reads and writes it.

use serde::de::{DeserializeOwned, DeserializeSeed};
use std::marker::PhantomData;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

use super::message_pack::{self, MESSAGE_PACK_MARKER};

/// Why a frame could not be read, or its payload not decoded.
#[derive(Debug, thiserror::Error)]
pub enum FrameError {
    #[error("{0}")]
    Io(#[from] std::io::Error),
    #[error("{0}")]
    Framing(String),
    #[error("{message}")]
    Deserialize { message: String, tail: String },
}

pub type Result<T> = std::result::Result<T, FrameError>;

const MESSAGE_HEADER_PREFIX: &[u8] = b"NX_MSG_";
const MAX_LENGTH_DIGITS: usize = 16;
pub const DEFAULT_MAX_MESSAGE_SIZE: u64 = 2 * 1024 * 1024 * 1024;

/// What `NX_MAX_MESSAGE_SIZE` allows in bytes, or `None` when 0 removes the
/// limit.
pub fn max_message_size() -> Option<u64> {
    parse_max_message_size(std::env::var("NX_MAX_MESSAGE_SIZE").ok().as_deref())
}

/// Reads the limit as `getMaxMessageSize` does with `Number()`, so `1e6`,
/// ` 100 ` and `0x100` mean the same on both sides of the socket. A fraction
/// rounds down: lengths are whole, so `0.5` still refuses every frame.
fn parse_max_message_size(configured: Option<&str>) -> Option<u64> {
    let Some(configured) = configured.filter(|c| !c.is_empty()) else {
        return Some(DEFAULT_MAX_MESSAGE_SIZE);
    };
    match js_number(configured) {
        Some(bytes) if bytes.is_finite() && bytes >= 0.0 => (bytes > 0.0).then_some(bytes as u64),
        _ => {
            tracing::warn!(
                "NX_MAX_MESSAGE_SIZE must be a non-negative number of bytes, but was {configured:?}. Using the default of {DEFAULT_MAX_MESSAGE_SIZE}."
            );
            Some(DEFAULT_MAX_MESSAGE_SIZE)
        }
    }
}

/// `Number(text)` for the spellings a byte count can take.
fn js_number(text: &str) -> Option<f64> {
    let text = text.trim();
    if text.is_empty() {
        return Some(0.0);
    }
    let radix = match text.get(..2).map(str::to_ascii_lowercase).as_deref() {
        Some("0x") => 16,
        Some("0o") => 8,
        Some("0b") => 2,
        _ => return text.parse().ok(),
    };
    let digits = &text[2..];
    if digits.is_empty() {
        return None;
    }
    digits.chars().try_fold(0.0, |n: f64, c| {
        c.to_digit(radix)
            .map(|d| n * f64::from(radix) + f64::from(d))
    })
}

pub async fn write_frame<W: AsyncWrite + Unpin>(writer: &mut W, payload: &[u8]) -> Result<()> {
    writer
        .write_all(format!("NX_MSG_{}:", payload.len()).as_bytes())
        .await?;
    writer.write_all(payload).await?;
    writer.flush().await?;
    Ok(())
}

/// Reads one frame. `Ok(None)` is a clean close between frames.
pub async fn read_frame<R: AsyncRead + Unpin>(
    reader: &mut R,
    max_message_size: Option<u64>,
) -> Result<Option<Vec<u8>>> {
    let mut prefix = [0u8; MESSAGE_HEADER_PREFIX.len()];
    match reader.read(&mut prefix[..1]).await? {
        0 => return Ok(None),
        _ => reader.read_exact(&mut prefix[1..]).await?,
    };
    if prefix != MESSAGE_HEADER_PREFIX {
        return Err(FrameError::Framing(format!(
            "Expected a message to begin with 'NX_MSG_' but received {:?}. The stream is out of sync.",
            String::from_utf8_lossy(&prefix)
        )));
    }

    let mut length: u64 = 0;
    let mut digits = 0;
    loop {
        let byte = reader.read_u8().await?;
        match byte {
            b':' => break,
            b'0'..=b'9' if digits < MAX_LENGTH_DIGITS => {
                length = length * 10 + u64::from(byte - b'0');
                digits += 1;
            }
            b'0'..=b'9' => {
                return Err(FrameError::Framing(format!(
                    "Message header exceeded {} bytes without a ':'.",
                    MESSAGE_HEADER_PREFIX.len() + MAX_LENGTH_DIGITS + 1
                )));
            }
            _ => {
                return Err(FrameError::Framing(
                    "Message header contained a non-digit length. The stream is out of sync."
                        .into(),
                ));
            }
        }
    }
    if digits == 0 {
        return Err(FrameError::Framing(
            "Message header carried no length.".into(),
        ));
    }
    if length == 0 {
        return Err(FrameError::Framing(
            "Message header declared a zero-length payload.".into(),
        ));
    }
    if let Some(max) = max_message_size
        && length > max
    {
        return Err(FrameError::Framing(format!(
            "Message of {length} bytes exceeds the {max} byte limit. Set NX_MAX_MESSAGE_SIZE to raise it, or to 0 to remove it."
        )));
    }

    let length = usize::try_from(length).map_err(|_| {
        FrameError::Framing(format!("Message of {length} bytes cannot be addressed."))
    })?;
    let mut payload = vec![0u8; length];
    reader.read_exact(&mut payload).await?;
    Ok(Some(payload))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Format {
    Json,
    MessagePack,
    V8,
}

/// v8 payloads begin with 0xFF and MessagePack payloads with
/// `MESSAGE_PACK_MARKER`; no JSON document begins with either.
pub fn format_of(payload: &[u8]) -> Format {
    match payload.first() {
        Some(0xff) => Format::V8,
        Some(&MESSAGE_PACK_MARKER) => Format::MessagePack,
        _ => Format::Json,
    }
}

/// The format of a payload that is not MessagePack, for the error a peer
/// that reads only MessagePack reports.
pub fn foreign_format(payload: &[u8]) -> Option<&'static str> {
    match format_of(payload) {
        Format::MessagePack => None,
        Format::Json => Some("JSON"),
        Format::V8 => Some("v8-serialized"),
    }
}

/// Whether a payload is a JSON object or a MessagePack map.
pub fn is_map(payload: &[u8]) -> bool {
    match format_of(payload) {
        Format::Json => payload
            .iter()
            .find(|b| !b.is_ascii_whitespace())
            .is_some_and(|b| *b == b'{'),
        // fixmap, map16 and map32.
        Format::MessagePack => payload
            .get(1)
            .is_some_and(|b| matches!(b, 0x80..=0x8f | 0xde | 0xdf)),
        Format::V8 => false,
    }
}

/// Reads a JSON or MessagePack payload. A v8 payload is refused: only Node
/// can read it. `max_message_size` caps what MessagePack string references
/// expand to; pass the caller's captured limit, since reading the environment
/// off the JS thread is unsafe.
pub fn deserialize<T: DeserializeOwned>(
    payload: &[u8],
    max_message_size: Option<u64>,
) -> Result<T> {
    deserialize_seed(payload, max_message_size, PhantomData::<T>)
}

pub fn deserialize_seed<'a, S: DeserializeSeed<'a>>(
    payload: &'a [u8],
    max_message_size: Option<u64>,
    seed: S,
) -> Result<S::Value> {
    let failed = |message: String| FrameError::Deserialize {
        message,
        tail: describe_tail(payload),
    };
    match format_of(payload) {
        Format::Json => {
            let mut deserializer = serde_json::Deserializer::from_slice(payload);
            seed.deserialize(&mut deserializer)
                .and_then(|value| deserializer.end().map(|()| value))
                .map_err(|e| failed(e.to_string()))
        }
        Format::MessagePack => message_pack::deserialize_seed(payload, max_message_size, seed)
            .map_err(|e| failed(e.to_string())),
        Format::V8 => Err(failed(
            "Received a v8-serialized message, which only Node can read".into(),
        )),
    }
}

/// The first bytes of a payload, for an error message, as `describeMessage`
/// renders them: JSON as whole characters, anything else as hex.
pub fn describe_head(payload: &[u8], max_bytes: usize) -> String {
    let format = format_of(payload);
    let window = &payload[..payload.len().min(max_bytes)];
    let (shown, text) = match format {
        Format::Json => {
            let valid = match std::str::from_utf8(window) {
                Ok(text) => text,
                Err(e) => std::str::from_utf8(&window[..e.valid_up_to()]).unwrap_or_default(),
            };
            (valid.len(), valid.to_string())
        }
        Format::MessagePack | Format::V8 => (
            window.len(),
            window.iter().map(|b| format!("{b:02x}")).collect(),
        ),
    };
    let name = match format {
        Format::Json => "json",
        Format::MessagePack => "msgpack",
        Format::V8 => "v8",
    };
    let elided = if shown < payload.len() {
        format!(", first {shown} shown")
    } else {
        String::new()
    };
    format!("{name}, {} bytes{elided}\n{text}", payload.len())
}

/// The last bytes of a payload, for an error message.
pub fn describe_tail(payload: &[u8]) -> String {
    let tail = &payload[payload.len().saturating_sub(300)..];
    match format_of(payload) {
        Format::Json => String::from_utf8_lossy(tail).into_owned(),
        Format::MessagePack | Format::V8 => tail.iter().map(|b| format!("{b:02x}")).collect(),
    }
}

#[cfg(test)]
mod tests {

    #[test]
    fn reads_the_size_limit_as_the_ts_client_does() {
        let default = Some(DEFAULT_MAX_MESSAGE_SIZE);
        assert_eq!(parse_max_message_size(None), default);
        assert_eq!(parse_max_message_size(Some("")), default);
        assert_eq!(parse_max_message_size(Some("1048576")), Some(1_048_576));
        assert_eq!(parse_max_message_size(Some("1e6")), Some(1_000_000));
        assert_eq!(parse_max_message_size(Some(" 100 ")), Some(100));
        assert_eq!(parse_max_message_size(Some("0x100")), Some(256));
        assert_eq!(parse_max_message_size(Some("0O17")), Some(15));
        assert_eq!(parse_max_message_size(Some("0b11")), Some(3));
        assert_eq!(parse_max_message_size(Some("2.5")), Some(2));
        assert_eq!(parse_max_message_size(Some("0.5")), Some(0));
        assert_eq!(parse_max_message_size(Some("0")), None);
        assert_eq!(parse_max_message_size(Some("  ")), None);
        for invalid in ["-1", "ten", "Infinity", "NaN", "0x", "0x+5", "0x1p3"] {
            assert_eq!(parse_max_message_size(Some(invalid)), default, "{invalid}");
        }
    }

    #[tokio::test]
    async fn a_limit_below_one_byte_refuses_every_frame() {
        assert!(matches!(
            read(b"NX_MSG_1:1", parse_max_message_size(Some("0.5"))).await,
            Err(FrameError::Framing(_))
        ));
    }

    use super::*;

    async fn read(bytes: &[u8], max: Option<u64>) -> Result<Option<Vec<u8>>> {
        read_frame(&mut &bytes[..], max).await
    }

    #[tokio::test]
    async fn reads_a_frame_and_then_a_clean_close() {
        let mut bytes: &[u8] = b"NX_MSG_2:{}";
        assert_eq!(
            read_frame(&mut bytes, None).await.unwrap(),
            Some(b"{}".to_vec())
        );
        assert_eq!(read_frame(&mut bytes, None).await.unwrap(), None);
    }

    #[tokio::test]
    async fn round_trips_what_it_writes() {
        let mut written = Vec::new();
        write_frame(&mut written, br#"["a"]"#).await.unwrap();
        assert_eq!(
            read(&written, None).await.unwrap(),
            Some(br#"["a"]"#.to_vec())
        );
    }

    #[tokio::test]
    async fn refuses_a_stream_that_is_out_of_sync() {
        assert!(matches!(
            read(b"garbage", None).await,
            Err(FrameError::Framing(_))
        ));
    }

    #[tokio::test]
    async fn refuses_headers_without_a_usable_length() {
        for header in [
            &b"NX_MSG_:"[..],
            b"NX_MSG_0:",
            b"NX_MSG_1x:",
            b"NX_MSG_12345678901234567:",
        ] {
            assert!(
                matches!(read(header, None).await, Err(FrameError::Framing(_))),
                "{}",
                String::from_utf8_lossy(header)
            );
        }
    }

    #[tokio::test]
    async fn refuses_a_frame_over_the_limit_before_reading_it() {
        let error = read(b"NX_MSG_11:", Some(10)).await.unwrap_err();
        assert!(error.to_string().contains("exceeds the 10 byte limit"));
    }

    #[tokio::test]
    async fn reports_a_frame_cut_short_as_io() {
        assert!(matches!(
            read(b"NX_MSG_10:[\"a", None).await,
            Err(FrameError::Io(e)) if e.kind() == std::io::ErrorKind::UnexpectedEof
        ));
    }
}
