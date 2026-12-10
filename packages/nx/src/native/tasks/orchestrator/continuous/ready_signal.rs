//! `ReadySignalServer`: the `ready` messages of producers whose `readyWhen`
//! is `signal`, sent by `emitReadySignal` over a `PseudoIPCServer` socket

use std::cell::{Cell, RefCell};
use std::collections::{HashMap, HashSet};
use std::rc::Rc;
use std::time::Duration;

use serde_json::{Map, Value};

use nx_js_value::string_to_number;
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::sync::oneshot;
use tokio::task::AbortHandle;

pub const READY_SIGNAL_SOCKET_ENV: &str = "NX_READY_SIGNAL_SOCKET";
pub const READY_SIGNAL_TASK_ENV: &str = "NX_READY_SIGNAL_TASK";

const HEADER_PREFIX: &[u8] = b"NX_MSG_";
// `NX_MSG_`, 16 digits and `:`
const MAX_HEADER_LENGTH: usize = HEADER_PREFIX.len() + 16 + 1;
const DEFAULT_MAX_MESSAGE_SIZE: f64 = 2.0 * 1024.0 * 1024.0 * 1024.0;
const ACCEPT_RETRY: Duration = Duration::from_millis(50);

/// What a signal carries: the address the producer listens on, if it said
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReadySignal {
    pub url: Option<String>,
}

#[derive(Default)]
struct Subscriptions {
    listeners: HashMap<String, oneshot::Sender<ReadySignal>>,
    /// A producer can signal before its probe subscribes. Only tasks given
    /// the socket are buffered for.
    early: HashMap<String, ReadySignal>,
    issued: HashSet<String>,
}

pub struct ReadySignalServer {
    path: String,
    max_message_size: f64,
    subscriptions: Rc<RefCell<Subscriptions>>,
    /// The accept loop and each connection's reader
    tasks: Rc<RefCell<Vec<AbortHandle>>>,
    started: Cell<bool>,
}

impl ReadySignalServer {
    /// `max_message_size` is `NX_MAX_MESSAGE_SIZE`, as `getMaxMessageSize` reads it
    pub fn new(path: String, max_message_size: Option<&str>) -> Self {
        Self {
            path,
            max_message_size: parse_max_message_size(max_message_size),
            subscriptions: Rc::default(),
            tasks: Rc::default(),
            started: Cell::new(false),
        }
    }

    /// The env that points a producer at this server, which starts listening
    /// on the first call
    pub fn env(&self, task_id: &str) -> std::io::Result<[(String, String); 2]> {
        if !self.started.get() {
            self.listen()?;
        }
        self.subscriptions
            .borrow_mut()
            .issued
            .insert(task_id.to_string());
        Ok([
            (READY_SIGNAL_SOCKET_ENV.to_string(), self.path.clone()),
            (READY_SIGNAL_TASK_ENV.to_string(), task_id.to_string()),
        ])
    }

    /// Resolves with the task's first signal, including one sent before this call
    pub fn subscribe(&self, task_id: &str) -> oneshot::Receiver<ReadySignal> {
        let (tx, rx) = oneshot::channel();
        let mut subscriptions = self.subscriptions.borrow_mut();
        subscriptions.issued.remove(task_id);
        match subscriptions.early.remove(task_id) {
            Some(signal) => {
                let _ = tx.send(signal);
            }
            None => {
                subscriptions.listeners.insert(task_id.to_string(), tx);
            }
        }
        rx
    }

    /// Stops listening and removes the socket file, as closing a Node server
    /// does. A named pipe goes with its last handle.
    pub fn close(&self) {
        for task in self.tasks.borrow_mut().drain(..) {
            task.abort();
        }
        if self.started.replace(false) && cfg!(unix) {
            let _ = std::fs::remove_file(&self.path);
        }
    }

    /// A named pipe, as Node's server listens on Windows. The next instance
    /// is made as soon as one connects; libuv waits out a busy pipe.
    #[cfg(windows)]
    fn listen(&self) -> std::io::Result<()> {
        use tokio::net::windows::named_pipe::ServerOptions;
        let path = self.path.clone();
        let mut server = super::super::process::pipe_security::create(
            ServerOptions::new().first_pipe_instance(true),
            &path,
        )?;
        self.started.set(true);
        let subscriptions = Rc::clone(&self.subscriptions);
        let tasks = Rc::clone(&self.tasks);
        let limit = self.max_message_size;
        let accept = tokio::task::spawn_local(async move {
            loop {
                let connected = server.connect().await;
                let next = loop {
                    match super::super::process::pipe_security::create(&ServerOptions::new(), &path)
                    {
                        Ok(next) => break next,
                        Err(_) => tokio::time::sleep(ACCEPT_RETRY).await,
                    }
                };
                let stream = std::mem::replace(&mut server, next);
                if connected.is_err() {
                    continue;
                }
                let subscriptions = Rc::clone(&subscriptions);
                let reader = tokio::task::spawn_local(read_messages(stream, limit, subscriptions));
                let mut tasks = tasks.borrow_mut();
                tasks.retain(|task| !task.is_finished());
                tasks.push(reader.abort_handle());
            }
        });
        self.tasks.borrow_mut().push(accept.abort_handle());
        Ok(())
    }

    #[cfg(unix)]
    fn listen(&self) -> std::io::Result<()> {
        // A previous process with this pid may have left its socket behind
        let _ = std::fs::remove_file(&self.path);
        let listener = tokio::net::UnixListener::bind(&self.path)?;
        self.started.set(true);
        let subscriptions = Rc::clone(&self.subscriptions);
        let tasks = Rc::clone(&self.tasks);
        let limit = self.max_message_size;
        let accept = tokio::task::spawn_local(async move {
            loop {
                let stream = match listener.accept().await {
                    Ok((stream, _)) => stream,
                    // As libuv, which keeps listening past EMFILE or ECONNABORTED
                    Err(_) => {
                        tokio::time::sleep(ACCEPT_RETRY).await;
                        continue;
                    }
                };
                let subscriptions = Rc::clone(&subscriptions);
                let reader = tokio::task::spawn_local(read_messages(stream, limit, subscriptions));
                let mut tasks = tasks.borrow_mut();
                tasks.retain(|task| !task.is_finished());
                tasks.push(reader.abort_handle());
            }
        });
        self.tasks.borrow_mut().push(accept.abort_handle());
        Ok(())
    }
}

impl Drop for ReadySignalServer {
    fn drop(&mut self) {
        self.close();
    }
}

fn parse_max_message_size(configured: Option<&str>) -> f64 {
    let Some(configured) = configured.filter(|c| !c.is_empty()) else {
        return DEFAULT_MAX_MESSAGE_SIZE;
    };
    match string_to_number(configured) {
        size if size.is_finite() && size >= 0.0 => size,
        _ => DEFAULT_MAX_MESSAGE_SIZE,
    }
}

/// Reads framed messages until the peer closes or breaks the framing, which
/// nothing resynchronizes
async fn read_messages(
    mut stream: impl AsyncRead + Unpin,
    max_message_size: f64,
    subscriptions: Rc<RefCell<Subscriptions>>,
) {
    let mut buffered = Vec::new();
    let mut chunk = [0u8; 8192];
    loop {
        loop {
            match next_frame(&buffered, max_message_size) {
                Frame::Incomplete => break,
                Frame::Broken => return,
                Frame::Message { start, end } => {
                    if let Some((task_id, signal)) = ready_signal(&buffered[start..end]) {
                        dispatch(&subscriptions, task_id, signal);
                    }
                    buffered.drain(..end);
                }
            }
        }
        match stream.read(&mut chunk).await {
            Ok(0) | Err(_) => return,
            Ok(read) => buffered.extend_from_slice(&chunk[..read]),
        }
    }
}

fn dispatch(subscriptions: &RefCell<Subscriptions>, task_id: String, signal: ReadySignal) {
    let mut subscriptions = subscriptions.borrow_mut();
    if let Some(listener) = subscriptions.listeners.remove(&task_id) {
        let _ = listener.send(signal);
    } else if subscriptions.issued.contains(&task_id) {
        subscriptions.early.entry(task_id).or_insert(signal);
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(in crate::native::tasks::orchestrator) enum Frame {
    Incomplete,
    Broken,
    /// The payload's range in the buffer, and where the frame ends
    Message {
        start: usize,
        end: usize,
    },
}

/// `consumeMessagesFromSocket`'s framing: `NX_MSG_<length>:<payload>`
pub(in crate::native::tasks::orchestrator) fn next_frame(
    buffered: &[u8],
    max_message_size: f64,
) -> Frame {
    for (i, expected) in HEADER_PREFIX.iter().enumerate() {
        match buffered.get(i) {
            None => return Frame::Incomplete,
            Some(byte) if byte != expected => return Frame::Broken,
            Some(_) => {}
        }
    }
    let mut length: u64 = 0;
    let head = &buffered[..buffered.len().min(MAX_HEADER_LENGTH)];
    for (i, &byte) in head.iter().enumerate().skip(HEADER_PREFIX.len()) {
        if byte == b':' {
            if i == HEADER_PREFIX.len()
                || length == 0
                || (max_message_size > 0.0 && length as f64 > max_message_size)
            {
                return Frame::Broken;
            }
            let start = i + 1;
            let Some(end) = usize::try_from(length)
                .ok()
                .and_then(|l| start.checked_add(l))
            else {
                return Frame::Broken;
            };
            return if buffered.len() < end {
                Frame::Incomplete
            } else {
                Frame::Message { start, end }
            };
        }
        if !byte.is_ascii_digit() {
            return Frame::Broken;
        }
        length = length * 10 + u64::from(byte - b'0');
    }
    if head.len() >= MAX_HEADER_LENGTH {
        Frame::Broken
    } else {
        Frame::Incomplete
    }
}

/// The task and url of a `TO_PARENT_FROM_CHILDREN` message carrying an
/// `nx-ready-signal:ready`, in JSON or, under `NX_USE_V8_SERIALIZER`, V8's format
fn ready_signal(payload: &[u8]) -> Option<(String, ReadySignal)> {
    let message = if payload.first() == Some(&0xff) {
        V8Reader::new(payload).read()?
    } else {
        serde_json::from_str(&String::from_utf8_lossy(payload)).ok()?
    };
    if message.get("type")?.as_str()? != "TO_PARENT_FROM_CHILDREN" {
        return None;
    }
    let signal = message.get("message")?;
    if signal.get("type")?.as_str()? != "nx-ready-signal:ready" {
        return None;
    }
    let task_id = signal.get("taskId")?.as_str()?.to_string();
    let url = signal
        .get("url")
        .and_then(Value::as_str)
        .filter(|url| !url.is_empty())
        .map(str::to_string);
    Some((task_id, ReadySignal { url }))
}

/// Deeper objects would overflow this thread's stack. `emitReadySignal` nests two
const MAX_V8_DEPTH: usize = 32;

/// The part of V8's serialization format that strings, numbers, booleans and
/// plain objects use
struct V8Reader<'a> {
    bytes: &'a [u8],
    at: usize,
}

impl<'a> V8Reader<'a> {
    fn new(bytes: &'a [u8]) -> Self {
        Self { bytes, at: 0 }
    }

    fn read(mut self) -> Option<Value> {
        if self.byte()? != 0xff {
            return None;
        }
        self.varint()?;
        self.value(0)
    }

    fn byte(&mut self) -> Option<u8> {
        let byte = *self.bytes.get(self.at)?;
        self.at += 1;
        Some(byte)
    }

    fn take(&mut self, length: u64) -> Option<&'a [u8]> {
        let end = self.at.checked_add(usize::try_from(length).ok()?)?;
        let taken = self.bytes.get(self.at..end)?;
        self.at = end;
        Some(taken)
    }

    fn varint(&mut self) -> Option<u64> {
        let mut value = 0u64;
        for shift in (0..64).step_by(7) {
            let byte = self.byte()?;
            value |= u64::from(byte & 0x7f) << shift;
            if byte & 0x80 == 0 {
                return Some(value);
            }
        }
        None
    }

    fn value(&mut self, depth: usize) -> Option<Value> {
        loop {
            return Some(match self.byte()? {
                // Aligns a two-byte string
                0x00 => continue,
                b'"' => {
                    let length = self.varint()?;
                    Value::String(self.take(length)?.iter().map(|&b| char::from(b)).collect())
                }
                b'c' => {
                    let length = self.varint()?;
                    let units: Vec<u16> = self
                        .take(length)?
                        .chunks_exact(2)
                        .map(|unit| u16::from_le_bytes([unit[0], unit[1]]))
                        .collect();
                    Value::String(String::from_utf16_lossy(&units))
                }
                b'o' if depth == MAX_V8_DEPTH => return None,
                b'o' => {
                    let mut object = Map::new();
                    loop {
                        if self.bytes.get(self.at) == Some(&b'{') {
                            self.at += 1;
                            self.varint()?;
                            break Value::Object(object);
                        }
                        let Value::String(key) = self.value(depth + 1)? else {
                            return None;
                        };
                        let value = self.value(depth + 1)?;
                        object.insert(key, value);
                    }
                }
                b'_' | b'0' => Value::Null,
                b'T' => Value::Bool(true),
                b'F' => Value::Bool(false),
                b'I' => {
                    let zigzag = self.varint()?;
                    let n = (zigzag >> 1) as i64 ^ -((zigzag & 1) as i64);
                    Value::from(n)
                }
                b'N' => {
                    let bytes: [u8; 8] = self.take(8)?.try_into().ok()?;
                    serde_json::Number::from_f64(f64::from_le_bytes(bytes))
                        .map_or(Value::Null, Value::Number)
                }
                _ => return None,
            });
        }
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use tokio::io::AsyncWriteExt;
    use tokio::net::UnixStream;

    /// A regression fails rather than hangs
    fn block_on<T>(future: impl std::future::Future<Output = T>) -> T {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .enable_io()
            .build()
            .unwrap();
        let bounded = async { tokio::time::timeout(Duration::from_secs(10), future).await };
        tokio::task::LocalSet::new()
            .block_on(&runtime, bounded)
            .expect("the test finishes")
    }

    fn hex(s: &str) -> Vec<u8> {
        (0..s.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap())
            .collect()
    }

    fn frame(payload: &[u8]) -> Vec<u8> {
        let mut framed = format!("NX_MSG_{}:", payload.len()).into_bytes();
        framed.extend_from_slice(payload);
        framed
    }

    fn json(task_id: &str, url: Option<&str>) -> Vec<u8> {
        let mut message = serde_json::json!({ "type": "nx-ready-signal:ready", "taskId": task_id });
        if let Some(url) = url {
            message["url"] = url.into();
        }
        serde_json::json!({ "type": "TO_PARENT_FROM_CHILDREN", "message": message })
            .to_string()
            .into_bytes()
    }

    fn signal(url: Option<&str>) -> ReadySignal {
        ReadySignal {
            url: url.map(str::to_string),
        }
    }

    #[test]
    fn reads_what_v8_serialize_writes() {
        // `v8.serialize` of the messages `emitReadySignal` sends, from Node 26
        let cases = [
            (
                "ff0f6f2204747970652217544f5f504152454e545f46524f4d5f4348494c4452454e22076d6573736167656f22047479706522156e782d72656164792d7369676e616c3a726561647922067461736b49642207623a7365727665220375726c2216687474703a2f2f6c6f63616c686f73743a343230302f7b037b02",
                Some(("b:serve", Some("http://localhost:4200/"))),
            ),
            (
                "ff0f6f2204747970652217544f5f504152454e545f46524f4d5f4348494c4452454e22076d6573736167656f22047479706522156e782d72656164792d7369676e616c3a726561647922067461736b496422096170703a73e97276657b027b02",
                Some(("app:sérve", None)),
            ),
            (
                "ff0f6f2204747970652217544f5f504152454e545f46524f4d5f4348494c4452454e22076d6573736167656f22047479706522156e782d72656164792d7369676e616c3a726561647922067461736b49642207613a7365727665220375726c00632668007400740070003a002f002f00fc006e00ef002e0074006500730074003a0031002f00ac207b037b02",
                Some(("a:serve", Some("http://ünï.test:1/€"))),
            ),
            (
                "ff0f6f220474797065220b4348494c445f524541445922076d6573736167652201787b02",
                None,
            ),
        ];
        for (bytes, expected) in cases {
            let expected = expected.map(|(task, url)| (task.to_string(), signal(url)));
            assert_eq!(ready_signal(&hex(bytes)), expected, "{bytes}");
        }
    }

    #[test]
    fn drops_a_v8_message_nested_deeper_than_its_stack() {
        let mut bytes = vec![0xff, 0x0f];
        for _ in 0..100_000 {
            bytes.extend_from_slice(b"o\"\x01a");
        }
        assert_eq!(ready_signal(&bytes), None);
    }

    #[test]
    fn reads_only_ready_signals_in_json() {
        assert_eq!(
            ready_signal(&json("a:serve", Some("http://x/"))),
            Some(("a:serve".into(), signal(Some("http://x/"))))
        );
        assert_eq!(
            ready_signal(&json("a:serve", Some(""))),
            Some(("a:serve".into(), signal(None)))
        );
        let other =
            br#"{"type":"TO_PARENT_FROM_CHILDREN","message":{"type":"other","taskId":"a"}}"#;
        assert_eq!(ready_signal(other), None);
        let no_task = br#"{"type":"TO_PARENT_FROM_CHILDREN","message":{"type":"nx-ready-signal:ready","taskId":1}}"#;
        assert_eq!(ready_signal(no_task), None);
        assert_eq!(ready_signal(b"not json"), None);
    }

    #[test]
    fn frames_as_consume_messages_from_socket_does() {
        let limit = DEFAULT_MAX_MESSAGE_SIZE;
        assert_eq!(next_frame(b"NX_M", limit), Frame::Incomplete);
        assert_eq!(next_frame(b"NX_MSG_12", limit), Frame::Incomplete);
        assert_eq!(next_frame(b"NX_MSG_3:ab", limit), Frame::Incomplete);
        assert_eq!(
            next_frame(b"NX_MSG_3:abcNX", limit),
            Frame::Message { start: 9, end: 12 }
        );
        assert_eq!(next_frame(b"XX_MSG_3:abc", limit), Frame::Broken);
        assert_eq!(next_frame(b"NX_MSG_:abc", limit), Frame::Broken);
        assert_eq!(next_frame(b"NX_MSG_0:", limit), Frame::Broken);
        assert_eq!(next_frame(b"NX_MSG_1x:", limit), Frame::Broken);
        assert_eq!(
            next_frame(b"NX_MSG_12345678901234567", limit),
            Frame::Broken
        );
        assert_eq!(next_frame(b"NX_MSG_11:", 10.0), Frame::Broken);
        assert_eq!(
            next_frame(b"NX_MSG_10:0123456789", 10.0),
            Frame::Message { start: 10, end: 20 }
        );
        assert_eq!(next_frame(b"NX_MSG_11:", 0.0), Frame::Incomplete);
    }

    #[test]
    fn reads_the_message_size_limit_as_get_max_message_size_does() {
        assert_eq!(parse_max_message_size(None), DEFAULT_MAX_MESSAGE_SIZE);
        assert_eq!(parse_max_message_size(Some("")), DEFAULT_MAX_MESSAGE_SIZE);
        assert_eq!(parse_max_message_size(Some(" 64 ")), 64.0);
        assert_eq!(parse_max_message_size(Some("0")), 0.0);
        assert_eq!(parse_max_message_size(Some(" ")), 0.0);
        assert_eq!(parse_max_message_size(Some("0x10")), 16.0);
        assert_eq!(parse_max_message_size(Some("0b1")), 1.0);
        assert_eq!(parse_max_message_size(Some("0o7")), 7.0);
        assert_eq!(parse_max_message_size(Some("-1")), DEFAULT_MAX_MESSAGE_SIZE);
        assert_eq!(
            parse_max_message_size(Some("lots")),
            DEFAULT_MAX_MESSAGE_SIZE
        );
    }

    #[test]
    fn delivers_signals_sent_before_and_after_the_subscription() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("r.sock").to_string_lossy().to_string();
        block_on(async {
            let server = ReadySignalServer::new(path.clone(), None);
            let env = server.env("early").unwrap();
            assert_eq!(env[0], (READY_SIGNAL_SOCKET_ENV.into(), path.clone()));
            assert_eq!(env[1], (READY_SIGNAL_TASK_ENV.into(), "early".into()));
            server.env("late").unwrap();
            let mut client = UnixStream::connect(&path).await.unwrap();
            // Two frames in one write, the second split across two
            let mut bytes = frame(&json("early", Some("http://e/")));
            bytes.extend(frame(&json("never-issued", None)));
            let late = frame(&json("late", None));
            bytes.extend_from_slice(&late[..5]);
            client.write_all(&bytes).await.unwrap();
            let late_signal = server.subscribe("late");
            while !server.subscriptions.borrow().early.contains_key("early") {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            assert_eq!(
                server.subscribe("early").await.unwrap(),
                signal(Some("http://e/"))
            );
            client.write_all(&late[5..]).await.unwrap();
            assert_eq!(late_signal.await.unwrap(), signal(None));
            assert!(server.subscriptions.borrow().early.is_empty());
        });
    }

    #[test]
    fn a_broken_frame_ends_its_connection_only() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("r.sock").to_string_lossy().to_string();
        block_on(async {
            let server = ReadySignalServer::new(path.clone(), None);
            server.env("a").unwrap();
            server.env("b").unwrap();
            let mut broken = UnixStream::connect(&path).await.unwrap();
            let mut bytes = b"garbage".to_vec();
            bytes.extend(frame(&json("a", None)));
            broken.write_all(&bytes).await.unwrap();
            let mut good = UnixStream::connect(&path).await.unwrap();
            good.write_all(&frame(&json("b", None))).await.unwrap();
            let a = server.subscribe("a");
            let b = server.subscribe("b");
            assert_eq!(b.await.unwrap(), signal(None));
            // The server closed the broken connection without reading on
            let mut rest = Vec::new();
            broken.read_to_end(&mut rest).await.unwrap();
            assert!(
                tokio::time::timeout(Duration::from_millis(50), a)
                    .await
                    .is_err()
            );
        });
    }

    #[test]
    fn closing_removes_the_socket() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("r.sock");
        // Left by a process whose pid this one reuses
        std::fs::write(&path, "stale").unwrap();
        block_on(async {
            let server = ReadySignalServer::new(path.to_string_lossy().to_string(), None);
            server.env("a").unwrap();
            assert!(UnixStream::connect(&path).await.is_ok());
            server.close();
        });
        assert!(!path.exists());
    }
}
