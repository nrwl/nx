//! The `PseudoIPCServer` side of `fork.js`, which forks a script on Windows
//! and carries its messages as `consumeMessagesFromSocket` frames

use std::io;

use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

use super::super::super::continuous::ready_signal::{Frame, next_frame};

const FROM_CHILD: &str = r#"{"type":"TO_PARENT_FROM_CHILDREN","message":"#;
const CHILD_READY: &str = r#"{"type":"CHILD_READY","#;

fn frame(payload: &str) -> Vec<u8> {
    let mut framed = format!("NX_MSG_{}:", payload.len()).into_bytes();
    framed.extend_from_slice(payload.as_bytes());
    framed
}

/// The messages a `PseudoIPCClient` sends, as the JSON its child sent
pub(super) struct Incoming<R> {
    read: R,
    buffered: Vec<u8>,
}

impl<R: AsyncRead + Unpin> Incoming<R> {
    pub fn new(read: R) -> Self {
        Self {
            read,
            buffered: Vec::new(),
        }
    }

    pub fn into_inner(self) -> R {
        self.read
    }

    /// The next message's JSON; `None` once the pipe closes
    pub async fn next_line(&mut self) -> io::Result<Option<String>> {
        let mut chunk = [0u8; 8192];
        loop {
            // Node's channel has no size limit
            match next_frame(&self.buffered, 0.0) {
                Frame::Broken => return Err(invalid("a frame out of sync")),
                Frame::Message { start, end } => {
                    let message = from_child(&self.buffered[start..end])?;
                    self.buffered.drain(..end);
                    match message {
                        Some(json) => return Ok(Some(json)),
                        None => continue,
                    }
                }
                Frame::Incomplete => {}
            }
            match self.read.read(&mut chunk).await? {
                0 => return Ok(None),
                read => self.buffered.extend_from_slice(&chunk[..read]),
            }
        }
    }
}

/// What a `PseudoIPCClient` frame carries from the child. Cut from the JSON
/// `sendMessageToParent` writes rather than parsed: serde_json rejects a lone
/// surrogate `JSON.parse` takes, and would sort its keys.
fn from_child(payload: &[u8]) -> io::Result<Option<String>> {
    let payload = std::str::from_utf8(payload).map_err(|_| invalid("a frame that is not JSON"))?;
    if payload.starts_with(CHILD_READY) {
        return Ok(None);
    }
    payload
        .strip_prefix(FROM_CHILD)
        .and_then(|rest| rest.strip_suffix('}'))
        .map(|json| Some(json.to_string()))
        .ok_or_else(|| invalid("a frame that is not a child's message"))
}

fn invalid(what: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, format!("fork.js sent {what}"))
}

/// Messages to a `PseudoIPCClient`; dropped, it disconnects the child, as a
/// closed channel does
pub(super) struct Outgoing<W: AsyncWrite + Unpin + Send + 'static> {
    write: Option<W>,
}

impl<W: AsyncWrite + Unpin + Send + 'static> Outgoing<W> {
    pub fn new(write: W) -> Self {
        Self { write: Some(write) }
    }

    /// The pipe, without the disconnect dropping it would send
    pub fn into_inner(mut self) -> Option<W> {
        self.write.take()
    }

    pub async fn send(&mut self, json: &str) -> io::Result<()> {
        let Some(write) = self.write.as_mut() else {
            return Ok(());
        };
        let payload = format!(r#"{{"type":"TO_CHILDREN_FROM_PARENT","message":{json}}}"#);
        write.write_all(&frame(&payload)).await?;
        write.flush().await
    }
}

impl<W: AsyncWrite + Unpin + Send + 'static> Drop for Outgoing<W> {
    fn drop(&mut self) {
        if let Some(mut write) = self.write.take()
            && let Ok(runtime) = tokio::runtime::Handle::try_current()
        {
            runtime.spawn(async move {
                let _ = write
                    .write_all(&frame(r#"{"type":"DISCONNECT_CHILD"}"#))
                    .await;
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn block_on<T>(future: impl std::future::Future<Output = T>) -> T {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(future)
    }

    #[test]
    fn reads_what_send_message_to_parent_writes() {
        block_on(async {
            let (mut client, server) = tokio::io::duplex(64);
            let mut incoming = Incoming::new(server);
            let mut bytes = frame(r#"{"type":"CHILD_READY","message":"1"}"#);
            for message in [r#"{"b":1,"a":"\ud800"}"#, "[2]"] {
                bytes.extend(frame(&format!("{FROM_CHILD}{message}}}")));
            }
            // In chunks smaller than a frame
            tokio::spawn(async move {
                for chunk in bytes.chunks(7) {
                    client.write_all(chunk).await.unwrap();
                }
            });
            assert_eq!(
                incoming.next_line().await.unwrap().unwrap(),
                r#"{"b":1,"a":"\ud800"}"#
            );
            assert_eq!(incoming.next_line().await.unwrap().unwrap(), "[2]");
            assert_eq!(incoming.next_line().await.unwrap(), None);
        });
    }

    #[test]
    fn fails_on_a_frame_it_cannot_read() {
        block_on(async {
            for bytes in [b"XX_MSG_1:{".to_vec(), frame(r#"{"type":"other"}"#), {
                // A V8-serialized payload
                let mut v8 = b"NX_MSG_2:".to_vec();
                v8.extend([0xff, 0x0f]);
                v8
            }] {
                let (mut client, server) = tokio::io::duplex(64);
                client.write_all(&bytes).await.unwrap();
                drop(client);
                let error = Incoming::new(server).next_line().await.unwrap_err();
                assert_eq!(error.kind(), io::ErrorKind::InvalidData);
            }
        });
    }

    #[test]
    fn sends_messages_then_a_disconnect_once_dropped() {
        block_on(async {
            let (client, mut server) = tokio::io::duplex(256);
            let mut outgoing = Outgoing::new(client);
            outgoing.send(r#"{"run":1}"#).await.unwrap();
            drop(outgoing);
            let mut read = String::new();
            server.read_to_string(&mut read).await.unwrap();
            assert_eq!(
                read,
                concat!(
                    r#"NX_MSG_54:{"type":"TO_CHILDREN_FROM_PARENT","message":{"run":1}}"#,
                    r#"NX_MSG_27:{"type":"DISCONNECT_CHILD"}"#
                )
            );
        });
    }
}
