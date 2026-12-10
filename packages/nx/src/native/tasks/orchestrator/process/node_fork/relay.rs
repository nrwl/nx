//! The parent's side of `fork.js`, which forks the script on Windows and
//! carries its messages over one named pipe, as `PseudoIPCServer` does

use std::collections::HashMap;
use std::future::Future;
use std::io;
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, Ordering};
use std::task::{Context, Poll, ready};

use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::net::windows::named_pipe::{NamedPipeServer, ServerOptions};

use super::super::plain_child::{self, Launch};
use super::pseudo_ipc::{Incoming, Outgoing};
use super::{IpcReceiver, IpcSender, NodeChild};

/// `fork(argv[last], ...)` through the `fork.js` `argv` starts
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

/// A `fork.js` pipe, and `env` with what tells `fork.js` its name
pub(crate) fn channel(
    env: &HashMap<String, String>,
) -> io::Result<(IpcReceiver, IpcSender, HashMap<String, String>)> {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let n = NEXT.fetch_add(1, Ordering::Relaxed);
    // Unguessable, so no other user can take the name first
    let id = uuid::Uuid::new_v4().simple();
    let name = format!(r"\\.\pipe\nx\{}-fork-{n}-{id}", std::process::id());
    let server = super::super::pipe_security::create(
        ServerOptions::new()
            .first_pipe_instance(true)
            .max_instances(1),
        &name,
    )?;
    // One connect future serves both halves and wakes only its last poller,
    // so drive `send` and `recv` from one task
    let (read, write) = tokio::io::split(PipeEnd::new(server));
    let mut env = env.clone();
    env.insert("NX_PSEUDO_IPC_PATH".into(), name);
    env.insert("NX_PSEUDO_IPC_FORK_ID".into(), n.to_string());
    Ok((
        IpcReceiver(Some(Incoming::new(read))),
        IpcSender(Some(Outgoing::new(write))),
        env,
    ))
}

/// Frees the pipe of a `fork.js` that never started, which nothing will
/// connect to
fn abandon(mut messages: IpcReceiver, mut sender: IpcSender) {
    let read = messages.0.take().map(Incoming::into_inner);
    let write = sender.0.take().and_then(Outgoing::into_inner);
    if let (Some(read), Some(write)) = (read, write) {
        read.unsplit(write).connecting.take();
    }
}

type Connecting = Pin<Box<dyn Future<Output = io::Result<NamedPipeServer>> + Send>>;

/// A pipe's server end, which waits for `fork.js` to connect before its first
/// read or write
pub(crate) struct PipeEnd {
    connecting: Option<Connecting>,
    pipe: Option<NamedPipeServer>,
}

impl Drop for PipeEnd {
    /// Holds the name until `fork.js` connects: freed earlier, another user
    /// could take it and talk to `fork.js` in Nx's place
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
