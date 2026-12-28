//! Forks a Node script with the IPC channel `child_process.fork` gives it:
//! JSON lines on a socket at fd 3, or on Windows, where Rust cannot hand a
//! child that fd, frames on the named pipe of `fork.js`, which forks it.

#[cfg(unix)]
use std::collections::HashMap;
#[cfg(unix)]
use std::ffi::CString;
use std::io;
#[cfg(unix)]
use std::os::fd::AsFd;
#[cfg(unix)]
use std::os::unix::net::UnixStream;

use serde::Deserialize;
use serde::de::IgnoredAny;
use serde_json::Value;
#[cfg(unix)]
use tokio::io::AsyncBufReadExt;
#[cfg(unix)]
use tokio::io::{AsyncWriteExt, BufReader, Lines};

use super::plain_child::PlainChild;
#[cfg(unix)]
use super::plain_child::{self, Launch};

#[cfg_attr(not(windows), allow(dead_code))]
mod pseudo_ipc;
#[cfg(windows)]
mod relay;
#[cfg(windows)]
pub use relay::{channel, fork};

#[cfg(unix)]
type Incoming = Lines<BufReader<tokio::net::unix::OwnedReadHalf>>;
#[cfg(unix)]
type Outgoing = tokio::net::unix::OwnedWriteHalf;
#[cfg(windows)]
type Incoming = pseudo_ipc::Incoming<tokio::io::ReadHalf<relay::PipeEnd>>;
#[cfg(windows)]
type Outgoing = pseudo_ipc::Outgoing<tokio::io::WriteHalf<relay::PipeEnd>>;

pub struct NodeChild {
    pub child: PlainChild,
    pub messages: IpcReceiver,
    pub sender: IpcSender,
}

pub struct IpcReceiver(Option<Incoming>);

pub struct IpcSender(Option<Outgoing>);

/// A message from the child, kept as the JSON it sent: serde_json rejects a
/// lone surrogate `JSON.parse` takes, and would sort its keys
#[derive(Debug)]
pub struct Message {
    pub json: String,
    /// Its `type`, when that is a number
    pub kind: Option<u64>,
}

/// The fields routing reads; the rest are skipped unchecked
#[derive(Deserialize, Default)]
struct Head {
    #[serde(rename = "type")]
    kind: Option<Value>,
    cmd: Option<Value>,
}

/// `argv` with `fork.js` after its `execPath` on Windows, where Rust cannot
/// hand Node its IPC channel, so `fork.js` forks the script as the
/// pseudo-terminal's forks do
pub fn through_relay(mut argv: Vec<String>, relay: &str) -> Vec<String> {
    if cfg!(windows) {
        argv.insert(1, relay.to_string());
    }
    argv
}

/// `fork(argv[last], { execArgv, stdio: ['inherit', 'pipe', 'pipe', 'ipc'] })`,
/// or with all of its output `inherit`ed. Not in a session of its own, as
/// Node's fork isn't detached.
#[cfg(unix)]
pub fn fork(
    argv: &[String],
    cwd: &str,
    env: &HashMap<String, String>,
    inherit_output: bool,
) -> io::Result<NodeChild> {
    let (parent, child_end) = UnixStream::pair()?;
    let child = plain_child::spawn_with(Launch {
        argv: argv
            .iter()
            .map(|a| CString::new(a.as_str()))
            .collect::<Result<_, _>>()
            .map_err(io::Error::other)?,
        cwd,
        env: &channel_env(env),
        stdin: plain_child::inherited_stdin(),
        new_session: false,
        fd3: Some(child_end.as_fd()),
        inherit_output,
    })?;
    drop(child_end);
    let (messages, sender) = connect(parent)?;
    Ok(NodeChild {
        child,
        messages,
        sender,
    })
}

/// `env` with what tells Node its channel is on fd 3
#[cfg(unix)]
pub fn channel_env(env: &HashMap<String, String>) -> HashMap<String, String> {
    let mut env = env.clone();
    env.insert("NODE_CHANNEL_FD".into(), "3".into());
    env.insert("NODE_CHANNEL_SERIALIZATION_MODE".into(), "json".into());
    env
}

/// The parent's side of a channel whose other end the child has on fd 3
#[cfg(unix)]
pub fn connect(parent: UnixStream) -> io::Result<(IpcReceiver, IpcSender)> {
    parent.set_nonblocking(true)?;
    let (read, write) = tokio::net::UnixStream::from_std(parent)?.into_split();
    Ok((
        IpcReceiver(Some(BufReader::new(read).lines())),
        IpcSender(Some(write)),
    ))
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
    /// once the channel closes, or is reset as a child dying with a message
    /// unread leaves it. A line that is not JSON closes it too, where Node
    /// would throw.
    pub async fn recv(&mut self) -> Option<io::Result<Message>> {
        loop {
            let lines = self.0.as_mut()?;
            let read = match lines.next_line().await {
                Ok(Some(line)) => parse(line),
                Err(e) if e.kind() == io::ErrorKind::InvalidData => Err(e),
                Ok(None) | Err(_) => {
                    self.0 = None;
                    return None;
                }
            };
            match read {
                Ok(Some(message)) => return Some(Ok(message)),
                Ok(None) => continue,
                Err(e) => {
                    self.0 = None;
                    return Some(Err(e));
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
        #[cfg(windows)]
        return write.send(json).await;
        #[cfg(unix)]
        {
            write.write_all(json.as_bytes()).await?;
            write.write_all(b"\n").await
        }
    }

    /// `child.disconnect()`: the child sees the channel close
    pub fn disconnect(&mut self) {
        self.0 = None;
    }
}

/// `None` for a message Node keeps from `'message'` listeners
fn parse(line: String) -> io::Result<Option<Message>> {
    // serde would read an array as the struct's fields in order
    let head = if line.starts_with('{') {
        serde_json::from_str::<Head>(&line).ok()
    } else {
        None
    };
    let head = match head {
        Some(head) => head,
        // Not an object, or a lone surrogate in a routed field: forwarded as is
        None => {
            serde_json::from_str::<IgnoredAny>(&line)
                .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
            Head::default()
        }
    };
    if head
        .cmd
        .as_ref()
        .and_then(Value::as_str)
        .is_some_and(is_internal)
    {
        return Ok(None);
    }
    Ok(Some(Message {
        kind: head.kind.as_ref().and_then(Value::as_u64),
        json: line,
    }))
}

/// Node's internal prefix, past which a `cmd` must go on
fn is_internal(cmd: &str) -> bool {
    cmd.len() > "NODE_".len() && cmd.starts_with("NODE_")
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::io::Read;

    fn env() -> HashMap<String, String> {
        HashMap::from([("PATH".into(), std::env::var("PATH").unwrap_or_default())])
    }

    fn sh(script: &str) -> Vec<String> {
        vec!["/bin/sh".into(), "-c".into(), script.into()]
    }

    #[test]
    fn forks_without_the_relay_off_windows() {
        let argv = vec!["node".to_string(), "s.js".to_string()];
        assert_eq!(through_relay(argv.clone(), "fork.js"), argv);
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
            let mut node = fork(&sh(script), "/", &env(), false).unwrap();
            node.sender.send(r#"{"type":0}"#).await.unwrap();
            let got = node.messages.recv().await.unwrap().unwrap();
            assert_eq!(got.json, r#"{"got":{"type":0}}"#);
            assert_eq!(got.kind, None);
            let bad = node.messages.recv().await.unwrap();
            assert_eq!(bad.unwrap_err().kind(), io::ErrorKind::InvalidData);
            // Untrusted once a line is not JSON
            assert!(!node.messages.open());
            assert!(node.messages.recv().await.is_none());
            plain_child::wait_exit(node.child.pid).unwrap();
            assert!(plain_child::reap(node.child.pid).unwrap().success());
        });
    }

    #[test]
    fn a_message_keeps_the_json_node_sent() {
        let routed = |line: &str| parse(line.into()).unwrap();
        // `JSON.parse` takes a lone surrogate, and keeps key order
        let m = routed(
            r#"{"type":1,"task":"b:build","result":{"terminalOutput":"ok \ud83c","z":1,"a":2}}"#,
        )
        .unwrap();
        assert_eq!(m.kind, Some(1));
        assert!(m.json.contains(r#"ok \ud83c","z":1,"a":2"#), "{}", m.json);
        let m = routed(r#"{"type":"\ud83c","cmd":5}"#).unwrap();
        assert_eq!(m.kind, None);
        // Read as `[type, task, cmd]`, it would be a task result
        assert_eq!(routed(r#"[1,"a"]"#).unwrap().kind, None);
        assert_eq!(routed(r#""text""#).unwrap().json, r#""text""#);
        assert!(routed(r#"{"cmd":"NODE_HANDLE_ACK"}"#).is_none());
        assert!(routed(r#"{"cmd":"NODE_"}"#).is_some());
        assert!(parse(r#"{"type":1"#.into()).is_err());
    }

    #[test]
    fn a_disconnect_closes_the_childs_channel() {
        run(async {
            let mut node = fork(&sh("cat <&3; echo closed"), "/", &env(), false).unwrap();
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

    // Linux resets a socket closed with data unread
    #[cfg(target_os = "linux")]
    #[test]
    fn a_reset_channel_closes_as_a_disconnect_does() {
        run(async {
            let (parent, child) = UnixStream::pair().unwrap();
            let (mut messages, mut sender) = connect(parent).unwrap();
            sender.send("1").await.unwrap();
            drop(child);
            assert!(messages.recv().await.is_none());
        });
    }
}
