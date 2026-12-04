//! Forks a Node script with the IPC channel `child_process.fork` gives it: a
//! socket on fd 3 carrying one JSON message per line.

use std::collections::HashMap;
use std::ffi::CString;
use std::io;
use std::os::fd::AsFd;

use serde_json::Value;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines};
use tokio::net::unix::{OwnedReadHalf, OwnedWriteHalf};

use super::plain_child::{self, Launch, PlainChild};

pub(super) struct NodeChild {
    pub child: PlainChild,
    pub messages: IpcReceiver,
    pub sender: IpcSender,
}

pub(super) struct IpcReceiver(Option<Lines<BufReader<OwnedReadHalf>>>);

pub(super) struct IpcSender(Option<OwnedWriteHalf>);

/// `fork(argv[last], { execArgv, stdio: ['inherit', 'pipe', 'pipe', 'ipc'] })`.
/// Not in a session of its own, as Node's fork isn't detached.
pub(super) fn fork(
    argv: &[String],
    cwd: &str,
    env: &HashMap<String, String>,
) -> io::Result<NodeChild> {
    let (parent, child_end) = std::os::unix::net::UnixStream::pair()?;
    let mut env = env.clone();
    env.insert("NODE_CHANNEL_FD".into(), "3".into());
    env.insert("NODE_CHANNEL_SERIALIZATION_MODE".into(), "json".into());
    let child = plain_child::spawn_with(Launch {
        argv: argv
            .iter()
            .map(|a| CString::new(a.as_str()))
            .collect::<Result<_, _>>()
            .map_err(io::Error::other)?,
        cwd,
        env: &env,
        stdin: plain_child::inherited_stdin(),
        new_session: false,
        fd3: Some(child_end.as_fd()),
    })?;
    drop(child_end);
    parent.set_nonblocking(true)?;
    let (read, write) = tokio::net::UnixStream::from_std(parent)?.into_split();
    Ok(NodeChild {
        child,
        messages: IpcReceiver(Some(BufReader::new(read).lines())),
        sender: IpcSender(Some(write)),
    })
}

impl IpcReceiver {
    pub fn open(&self) -> bool {
        self.0.is_some()
    }

    /// Reads no more, as after `child.disconnect()`
    pub fn close(&mut self) {
        self.0 = None;
    }

    /// The next message the child sends as `process.send` delivers it; `None`
    /// once the channel closes
    pub async fn recv(&mut self) -> Option<Value> {
        loop {
            let lines = self.0.as_mut()?;
            match lines.next_line().await {
                Ok(Some(line)) => match serde_json::from_str::<Value>(&line) {
                    Ok(message) if !is_internal(&message) => return Some(message),
                    _ => continue,
                },
                _ => {
                    self.0 = None;
                    return None;
                }
            }
        }
    }
}

impl IpcSender {
    /// `child.send(message)`, given as its JSON
    pub async fn send(&mut self, json: &str) -> io::Result<()> {
        let Some(write) = self.0.as_mut() else {
            return Ok(());
        };
        write.write_all(json.as_bytes()).await?;
        write.write_all(b"\n").await
    }

    /// `child.disconnect()`: the child sees the channel close
    pub fn disconnect(&mut self) {
        self.0 = None;
    }
}

/// Node keeps `{ cmd: 'NODE_…' }` messages from `'message'` listeners
fn is_internal(message: &Value) -> bool {
    message
        .get("cmd")
        .and_then(Value::as_str)
        .is_some_and(|cmd| cmd.len() > 4 && cmd.starts_with("NODE_"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::io::Read;

    fn env() -> HashMap<String, String> {
        HashMap::from([("PATH".into(), std::env::var("PATH").unwrap_or_default())])
    }

    fn sh(script: &str) -> Vec<String> {
        vec!["/bin/sh".into(), "-c".into(), script.into()]
    }

    fn run<T>(f: impl std::future::Future<Output = T>) -> T {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(f)
    }

    #[test]
    fn messages_go_both_ways_one_json_line_each() {
        run(async {
            let script = r#"
                [ "$NODE_CHANNEL_FD" = 3 ] && [ "$NODE_CHANNEL_SERIALIZATION_MODE" = json ] || exit 9
                read line <&3
                echo '{"cmd":"NODE_HANDLE_ACK"}' >&3
                echo "{\"got\":$line}" >&3
                echo 'not json' >&3
                echo '{"type":2}' >&3
            "#;
            let mut node = fork(&sh(script), "/", &env()).unwrap();
            node.sender.send(r#"{"type":0}"#).await.unwrap();
            assert_eq!(
                node.messages.recv().await,
                Some(json!({ "got": { "type": 0 } }))
            );
            assert_eq!(node.messages.recv().await, Some(json!({ "type": 2 })));
            assert_eq!(node.messages.recv().await, None);
            assert!(!node.messages.open());
            plain_child::wait_exit(node.child.pid).unwrap();
            assert!(plain_child::reap(node.child.pid).unwrap().success());
        });
    }

    #[test]
    fn a_disconnect_closes_the_childs_channel() {
        run(async {
            let mut node = fork(&sh("cat <&3; echo closed"), "/", &env()).unwrap();
            node.sender.send("1").await.unwrap();
            node.sender.disconnect();
            drop(node.messages);
            plain_child::wait_exit(node.child.pid).unwrap();
            assert!(plain_child::reap(node.child.pid).unwrap().success());
            let mut out = String::new();
            std::fs::File::from(node.child.stdout)
                .read_to_string(&mut out)
                .unwrap();
            assert_eq!(out, "1\nclosed\n");
        });
    }
}
