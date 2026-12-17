//! A framed connection over a local socket, as the daemon client and the
//! isolated plugin client open it.

use futures::FutureExt;
use interprocess::local_socket::tokio::{RecvHalf, SendHalf, Stream, prelude::*};
use interprocess::local_socket::{GenericFilePath, ToFsName};
use std::io;
use std::path::{Path, PathBuf};
use tokio::io::{AsyncBufReadExt, BufReader};

use super::framing::{FrameError, read_frame, write_frame};

pub struct Connection {
    reader: BufReader<RecvHalf>,
    writer: SendHalf,
    socket_path: PathBuf,
}

impl Connection {
    pub async fn dial(socket_path: &Path) -> io::Result<Self> {
        let name = socket_path.to_fs_name::<GenericFilePath>()?;
        let (reader, writer) = Stream::connect(name).await?.split();
        widen_send_buffer(&writer);
        Ok(Self {
            reader: BufReader::new(reader),
            writer,
            socket_path: socket_path.to_path_buf(),
        })
    }

    pub fn socket_path(&self) -> &Path {
        &self.socket_path
    }

    /// Whether the peer closed this idle connection, or left bytes on it that
    /// no request asked for. Either way it cannot carry a request.
    pub fn is_stale(&mut self) -> bool {
        self.reader.fill_buf().now_or_never().is_some()
    }

    pub async fn write(&mut self, payload: &[u8]) -> Result<(), FrameError> {
        write_frame(&mut self.writer, payload).await
    }

    /// `Ok(None)` is the peer closing the connection between frames.
    pub async fn read(
        &mut self,
        max_message_size: Option<u64>,
    ) -> Result<Option<Vec<u8>>, FrameError> {
        read_frame(&mut self.reader, max_message_size).await
    }

    pub fn into_halves(self) -> (BufReader<RecvHalf>, SendHalf) {
        (self.reader, self.writer)
    }
}

impl std::fmt::Debug for Connection {
    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        f.debug_struct("Connection")
            .field("socket_path", &self.socket_path)
            .finish()
    }
}

/// macOS gives a unix socket an 8 KiB send buffer, so a 10 MiB frame goes
/// out in about 1,500 writes. A wider one sends it about 20 times faster.
/// The receiving end's buffer makes no difference. Best effort: the default
/// still works.
#[cfg(unix)]
fn widen_send_buffer(socket: &SendHalf) {
    use nix::sys::socket::{setsockopt, sockopt};
    const SEND_BUFFER: usize = 4 * 1024 * 1024;
    let SendHalf::UdSocket(socket) = socket;
    let _ = setsockopt(socket, sockopt::SndBuf, &SEND_BUFFER);
}

#[cfg(not(unix))]
fn widen_send_buffer(_: &SendHalf) {}
