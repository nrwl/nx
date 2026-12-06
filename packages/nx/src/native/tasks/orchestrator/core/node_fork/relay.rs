//! The parent's side of `native-fork-relay.ts`, which forks the script on
//! Windows and carries its messages as JSON lines over two named pipes, one
//! each way: a named pipe cannot close one way only.

use std::collections::HashMap;
use std::future::Future;
use std::io;
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, Ordering};
use std::task::{Context, Poll, ready};

use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWrite, BufReader, ReadBuf};
use tokio::net::windows::named_pipe::{NamedPipeServer, ServerOptions};

use super::super::plain_child::{self, Launch};
use super::{IpcReceiver, IpcSender, NodeChild};

/// Where the relay reads its pipes' names
const TO_PARENT_ENV: &str = "NX_FORK_RELAY_TO_PARENT";
const TO_CHILD_ENV: &str = "NX_FORK_RELAY_TO_CHILD";

/// `fork(argv[last], ...)` through the relay `argv` starts
pub(crate) fn fork(
    argv: &[String],
    cwd: &str,
    env: &HashMap<String, String>,
    inherit_output: bool,
) -> io::Result<NodeChild> {
    let (messages, sender, env) = channel(env)?;
    let spawned = plain_child::spawn_with(Launch {
        argv,
        cwd,
        env: &env,
        inherit_output,
    });
    let child = match spawned {
        Ok(child) => child,
        Err(e) => {
            abandon(messages, sender);
            return Err(e);
        }
    };
    Ok(NodeChild {
        child,
        messages,
        sender,
    })
}

/// A relay's pipes, and `env` with what tells the relay their names
pub(crate) fn channel(
    env: &HashMap<String, String>,
) -> io::Result<(IpcReceiver, IpcSender, HashMap<String, String>)> {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let n = NEXT.fetch_add(1, Ordering::Relaxed);
    // Unguessable, each on its own, so no other user can take a name first
    let name = |way: &str| {
        let id = uuid::Uuid::new_v4().simple();
        format!(r"\\.\pipe\nx\{}-fork-{n}-{id}-{way}", std::process::id())
    };
    let (to_parent, to_child) = (name("to-parent"), name("to-child"));
    let server = |name: &str| {
        super::super::pipe_security::create(
            ServerOptions::new()
                .first_pipe_instance(true)
                .max_instances(1),
            name,
        )
    };
    let (inbound, outbound) = (server(&to_parent)?, server(&to_child)?);
    let mut env = env.clone();
    env.insert(TO_PARENT_ENV.into(), to_parent);
    env.insert(TO_CHILD_ENV.into(), to_child);
    Ok((
        IpcReceiver(Some(BufReader::new(PipeEnd::new(inbound)).lines())),
        IpcSender(Some(PipeEnd::new(outbound))),
        env,
    ))
}

/// Frees the pipes of a relay that never started, which nothing will connect to
fn abandon(mut messages: IpcReceiver, mut sender: IpcSender) {
    let ends = [
        messages
            .0
            .take()
            .map(|lines| lines.into_inner().into_inner()),
        sender.0.take(),
    ];
    for mut end in ends.into_iter().flatten() {
        end.connecting.take();
    }
}

type Connecting = Pin<Box<dyn Future<Output = io::Result<NamedPipeServer>> + Send>>;

/// A pipe's server end, which waits for the relay to connect before its first
/// read or write
pub(crate) struct PipeEnd {
    connecting: Option<Connecting>,
    pipe: Option<NamedPipeServer>,
}

impl Drop for PipeEnd {
    /// Holds the name until the relay connects: freed earlier, another user
    /// could take it and talk to the relay in Nx's place
    fn drop(&mut self) {
        if let Some(connecting) = self.connecting.take()
            && let Ok(runtime) = tokio::runtime::Handle::try_current()
        {
            runtime.spawn(async move {
                let _ = connecting.await;
            });
        }
    }
}

impl PipeEnd {
    fn new(server: NamedPipeServer) -> Self {
        let connecting = async move { server.connect().await.map(|()| server) };
        Self {
            connecting: Some(Box::pin(connecting)),
            pipe: None,
        }
    }

    fn poll_pipe(&mut self, cx: &mut Context<'_>) -> Poll<io::Result<Pin<&mut NamedPipeServer>>> {
        if let Some(connecting) = self.connecting.as_mut() {
            let connected = ready!(connecting.as_mut().poll(cx));
            self.connecting = None;
            self.pipe = Some(connected?);
        }
        Poll::Ready(match self.pipe.as_mut() {
            Some(pipe) => Ok(Pin::new(pipe)),
            None => Err(io::ErrorKind::NotConnected.into()),
        })
    }
}

impl AsyncRead for PipeEnd {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        ready!(self.get_mut().poll_pipe(cx))?.poll_read(cx, buf)
    }
}

impl AsyncWrite for PipeEnd {
    fn poll_write(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        ready!(self.get_mut().poll_pipe(cx))?.poll_write(cx, buf)
    }

    fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        ready!(self.get_mut().poll_pipe(cx))?.poll_flush(cx)
    }

    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        ready!(self.get_mut().poll_pipe(cx))?.poll_shutdown(cx)
    }
}
