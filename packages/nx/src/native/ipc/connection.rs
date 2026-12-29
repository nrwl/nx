//! A framed connection over a local socket, as the daemon client and the
//! isolated plugin client open it.

use futures::FutureExt;
use interprocess::local_socket::tokio::{RecvHalf, SendHalf, Stream, prelude::*};
use interprocess::local_socket::{GenericFilePath, ToFsName};
use std::future::Future;
use std::io;
use std::path::{Path, PathBuf};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, BufReader};

use super::framing::{FrameError, read_frame, write_frame};

pub struct Connection {
    reader: BufReader<RecvHalf>,
    writer: SendHalf,
    socket_path: PathBuf,
}

/// Why `Connection::dial_until` gave up.
#[derive(Debug)]
pub enum DialError<S> {
    /// The operating system denied permission, which retrying cannot change.
    Refused(io::Error),
    Stopped(S),
    OutOfAttempts,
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

    /// Dials every `delay` until the socket answers, for a peer that is still
    /// starting. Gives up early when `stopped` resolves.
    pub async fn dial_until<S>(
        socket_path: &Path,
        delay: Duration,
        attempts: u32,
        stopped: impl Future<Output = S>,
    ) -> Result<Self, DialError<S>> {
        tokio::pin!(stopped);
        for _ in 0..attempts {
            tokio::select! {
                biased;
                reason = &mut stopped => return Err(DialError::Stopped(reason)),
                _ = tokio::time::sleep(delay) => {}
            }
            match Self::dial(socket_path).await {
                Ok(connection) => return Ok(connection),
                Err(e) if e.kind() == io::ErrorKind::PermissionDenied => {
                    return Err(DialError::Refused(e));
                }
                Err(_) => {}
            }
        }
        Err(DialError::OutOfAttempts)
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

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::future::pending;
    use std::os::unix::fs::PermissionsExt;
    use std::os::unix::net::{UnixListener, UnixStream};

    const DELAY: Duration = Duration::from_millis(1);

    #[tokio::test]
    async fn dials_until_the_peer_listens() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("s");
        let (dialed, _listener) = tokio::join!(
            Connection::dial_until(&path, DELAY, 10_000, pending::<()>()),
            async {
                tokio::time::sleep(DELAY * 20).await;
                UnixListener::bind(&path).unwrap()
            }
        );
        assert_eq!(dialed.unwrap().socket_path(), path);
    }

    #[tokio::test]
    async fn stops_before_dialing_a_socket_that_would_answer() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("s");
        let _listener = UnixListener::bind(&path).unwrap();
        let error = Connection::dial_until(&path, Duration::ZERO, 10, async { "exited" })
            .await
            .unwrap_err();
        assert!(matches!(error, DialError::Stopped("exited")), "{error:?}");
    }

    #[tokio::test]
    async fn gives_up_after_its_attempts() {
        let dir = tempfile::tempdir().unwrap();
        let error = Connection::dial_until(&dir.path().join("s"), DELAY, 3, pending::<()>())
            .await
            .unwrap_err();
        assert!(matches!(error, DialError::OutOfAttempts), "{error:?}");
    }

    #[tokio::test]
    async fn does_not_retry_a_refusal() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("s");
        let _listener = UnixListener::bind(&path).unwrap();
        std::fs::set_permissions(&path, PermissionsExt::from_mode(0o000)).unwrap();
        // Some users bypass file modes, such as root with CAP_DAC_OVERRIDE.
        if UnixStream::connect(&path).is_ok() {
            return;
        }
        let error = Connection::dial_until(&path, DELAY, 10_000, pending::<()>())
            .await
            .unwrap_err();
        assert!(matches!(error, DialError::Refused(_)), "{error:?}");
    }
}
