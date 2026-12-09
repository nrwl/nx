//! `NX_MSG_<length>:<payload>` framing, as `utils/consume-messages-from-socket.ts`
//! reads and writes it.

use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

use super::error::{DaemonClientError, Result};

const MESSAGE_HEADER_PREFIX: &[u8] = b"NX_MSG_";
const MAX_LENGTH_DIGITS: usize = 16;
pub const DEFAULT_MAX_MESSAGE_SIZE: u64 = 2 * 1024 * 1024 * 1024;

/// What `NX_MAX_MESSAGE_SIZE` allows: a byte count, or 0 for no limit.
pub fn max_message_size() -> u64 {
    parse_max_message_size(std::env::var("NX_MAX_MESSAGE_SIZE").ok().as_deref())
}

/// Reads a byte count in decimal or exponent form as `getMaxMessageSize`
/// does with `Number()`, so `1e6` and ` 100 ` mean the same on both sides of
/// the socket. Unlike `Number()`, it falls back to the default for `0x`,
/// `0o` and `0b` forms and for a blank value, and it reads a fraction below
/// one as no limit.
fn parse_max_message_size(configured: Option<&str>) -> u64 {
    let Some(configured) = configured.filter(|c| !c.is_empty()) else {
        return DEFAULT_MAX_MESSAGE_SIZE;
    };
    match configured.trim().parse::<f64>() {
        Ok(bytes) if bytes.is_finite() && bytes >= 0.0 => bytes as u64,
        _ => {
            tracing::warn!(
                "NX_MAX_MESSAGE_SIZE must be a non-negative number of bytes, but was {configured:?}. Using the default of {DEFAULT_MAX_MESSAGE_SIZE}."
            );
            DEFAULT_MAX_MESSAGE_SIZE
        }
    }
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
    max_message_size: u64,
) -> Result<Option<Vec<u8>>> {
    let mut prefix = [0u8; MESSAGE_HEADER_PREFIX.len()];
    match reader.read(&mut prefix[..1]).await? {
        0 => return Ok(None),
        _ => reader.read_exact(&mut prefix[1..]).await?,
    };
    if prefix != MESSAGE_HEADER_PREFIX {
        return Err(DaemonClientError::Framing(format!(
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
                return Err(DaemonClientError::Framing(format!(
                    "Message header exceeded {} bytes without a ':'.",
                    MESSAGE_HEADER_PREFIX.len() + MAX_LENGTH_DIGITS + 1
                )));
            }
            _ => {
                return Err(DaemonClientError::Framing(
                    "Message header contained a non-digit length. The stream is out of sync."
                        .into(),
                ));
            }
        }
    }
    if digits == 0 {
        return Err(DaemonClientError::Framing(
            "Message header carried no length.".into(),
        ));
    }
    if length == 0 {
        return Err(DaemonClientError::Framing(
            "Message header declared a zero-length payload.".into(),
        ));
    }
    if max_message_size > 0 && length > max_message_size {
        return Err(DaemonClientError::Framing(format!(
            "Message of {length} bytes exceeds the {max_message_size} byte limit. Set NX_MAX_MESSAGE_SIZE to raise it, or to 0 to remove it."
        )));
    }

    let length = usize::try_from(length).map_err(|_| {
        DaemonClientError::Framing(format!("Message of {length} bytes cannot be addressed."))
    })?;
    let mut payload = vec![0u8; length];
    reader.read_exact(&mut payload).await?;
    Ok(Some(payload))
}

/// v8-serialized payloads begin with 0xFF, which no JSON document can.
pub fn is_json(payload: &[u8]) -> bool {
    payload.first() != Some(&0xff)
}

#[cfg(test)]
mod tests {

    #[test]
    fn reads_decimal_and_exponent_sizes_as_number_does() {
        assert_eq!(parse_max_message_size(None), DEFAULT_MAX_MESSAGE_SIZE);
        assert_eq!(parse_max_message_size(Some("")), DEFAULT_MAX_MESSAGE_SIZE);
        assert_eq!(parse_max_message_size(Some("1048576")), 1_048_576);
        assert_eq!(parse_max_message_size(Some("1e6")), 1_000_000);
        assert_eq!(parse_max_message_size(Some(" 100 ")), 100);
        assert_eq!(parse_max_message_size(Some("0")), 0);
        // Where it departs from `Number()`, as its doc says.
        for unmatched in ["0x10", "0o10", "0b10", "   "] {
            assert_eq!(
                parse_max_message_size(Some(unmatched)),
                DEFAULT_MAX_MESSAGE_SIZE
            );
        }
        assert_eq!(parse_max_message_size(Some("0.5")), 0);
        for invalid in ["-1", "ten", "Infinity", "NaN"] {
            assert_eq!(
                parse_max_message_size(Some(invalid)),
                DEFAULT_MAX_MESSAGE_SIZE
            );
        }
    }

    use super::*;

    async fn read(bytes: &[u8], max: u64) -> Result<Option<Vec<u8>>> {
        read_frame(&mut &bytes[..], max).await
    }

    #[tokio::test]
    async fn reads_a_frame_and_then_a_clean_close() {
        let mut bytes: &[u8] = b"NX_MSG_2:{}";
        assert_eq!(
            read_frame(&mut bytes, 0).await.unwrap(),
            Some(b"{}".to_vec())
        );
        assert_eq!(read_frame(&mut bytes, 0).await.unwrap(), None);
    }

    #[tokio::test]
    async fn round_trips_what_it_writes() {
        let mut written = Vec::new();
        write_frame(&mut written, br#"["a"]"#).await.unwrap();
        assert_eq!(read(&written, 0).await.unwrap(), Some(br#"["a"]"#.to_vec()));
    }

    #[tokio::test]
    async fn refuses_a_stream_that_is_out_of_sync() {
        assert!(matches!(
            read(b"garbage", 0).await,
            Err(DaemonClientError::Framing(_))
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
                matches!(read(header, 0).await, Err(DaemonClientError::Framing(_))),
                "{}",
                String::from_utf8_lossy(header)
            );
        }
    }

    #[tokio::test]
    async fn refuses_a_frame_over_the_limit_before_reading_it() {
        let error = read(b"NX_MSG_11:", 10).await.unwrap_err();
        assert!(error.to_string().contains("exceeds the 10 byte limit"));
    }

    #[tokio::test]
    async fn reports_a_frame_cut_short_as_io() {
        assert!(matches!(
            read(b"NX_MSG_10:[\"a", 0).await,
            Err(DaemonClientError::Io(e)) if e.kind() == std::io::ErrorKind::UnexpectedEof
        ));
    }
}
