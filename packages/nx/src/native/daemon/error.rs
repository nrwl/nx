use std::io;

use super::messages::DaemonErrorCode;
use crate::native::ipc::framing::FrameError;
use std::path::PathBuf;

/// Why a dial failed, in the terms `daemon/client/ts-client.ts` reports.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConnectFailure {
    PermissionDenied,
    NotFound,
    Refused,
    Reset,
    Other,
}

impl ConnectFailure {
    pub fn of(error: &io::Error) -> Self {
        match error.kind() {
            io::ErrorKind::PermissionDenied => Self::PermissionDenied,
            io::ErrorKind::NotFound => Self::NotFound,
            io::ErrorKind::ConnectionRefused => Self::Refused,
            io::ErrorKind::ConnectionReset => Self::Reset,
            _ => Self::Other,
        }
    }
}

#[derive(Debug, thiserror::Error)]
pub enum DaemonClientError {
    #[error("Unable to connect to daemon: no socket path available")]
    NotRunning,
    #[error("Version mismatch with daemon server")]
    VersionMismatch,
    /// The daemon runs on the other side of `NX_NATIVE_EXPERIMENT`.
    #[error("NX_NATIVE_EXPERIMENT mismatch with daemon server")]
    ModeMismatch,
    #[error("connect {socket_path}: {message}")]
    Connect {
        failure: ConnectFailure,
        socket_path: PathBuf,
        message: String,
    },
    #[error("Daemon process terminated and closed the connection")]
    ConnectionClosed,
    #[error("{0}")]
    Framing(String),
    #[error("Could not deserialize response from Nx daemon: {message}")]
    Deserialize { message: String, tail: String },
    /// The daemon answered with an error; carries it as JSON text.
    #[error("{}", daemon_error_message(.0))]
    Daemon(String),
    #[error("The daemon timed out while processing {0}")]
    Timeout(String),
    #[error("Failed to start or connect to the Nx Daemon process.")]
    StartFailed { refused_bind: bool },
    #[error(
        "Fatal Error: Something unexpected has occurred. Plugin Workers should not start a new daemon process. Please report this issue."
    )]
    PluginWorkerCannotStart,
    #[error(
        "Plugin worker lost its daemon connection and cannot reconnect: Daemon process terminated and closed the connection"
    )]
    PluginConnectionLost,
    #[error("Timed out waiting for daemon watcher registration")]
    RegistrationTimeout,
    #[error("{0}")]
    RegistrationFailed(String),
    #[error("Daemon disconnected before watcher registration completed")]
    RegistrationInterrupted,
    #[error("{0}")]
    Io(#[from] io::Error),
    #[error("{0}")]
    Json(#[from] serde_json::Error),
    #[error("{0}")]
    Callback(String),
}

impl DaemonClientError {
    /// A stable name for the TS side to branch on.
    pub fn code(&self) -> DaemonErrorCode {
        use DaemonErrorCode as Code;
        match self {
            Self::NotRunning => Code::DaemonNotRunning,
            Self::VersionMismatch => Code::DaemonVersionMismatch,
            Self::ModeMismatch => Code::DaemonModeMismatch,
            Self::Connect { failure, .. } => match failure {
                ConnectFailure::PermissionDenied => Code::DaemonConnectPermissionDenied,
                ConnectFailure::NotFound => Code::DaemonConnectNotFound,
                ConnectFailure::Refused => Code::DaemonConnectRefused,
                ConnectFailure::Reset => Code::DaemonConnectReset,
                ConnectFailure::Other => Code::DaemonConnectFailed,
            },
            Self::ConnectionClosed => Code::DaemonConnectionClosed,
            Self::Framing(_) => Code::DaemonFraming,
            Self::Deserialize { .. } => Code::DaemonDeserialize,
            Self::Daemon(_) => Code::DaemonError,
            Self::Timeout(_) => Code::DaemonTimeout,
            Self::StartFailed { refused_bind: true } => Code::DaemonStartRefusedBind,
            Self::StartFailed {
                refused_bind: false,
            } => Code::DaemonStartFailed,
            Self::PluginWorkerCannotStart => Code::DaemonPluginWorkerCannotStart,
            Self::PluginConnectionLost => Code::DaemonPluginConnectionLost,
            Self::RegistrationTimeout
            | Self::RegistrationFailed(_)
            | Self::RegistrationInterrupted => Code::DaemonRegistrationFailed,
            Self::Io(_) => Code::DaemonIo,
            Self::Json(_) => Code::DaemonJson,
            Self::Callback(_) => Code::DaemonCallback,
        }
    }

    /// The daemon could not build the project graph.
    pub fn is_project_graph_error(&self) -> bool {
        let Self::Daemon(error) = self else {
            return false;
        };
        serde_json::from_str::<serde_json::Value>(error)
            .is_ok_and(|error| error["name"] == "DaemonProjectGraphError")
    }

    /// The recorded daemon cannot serve this client and has to be replaced.
    pub(crate) fn is_mismatch(&self) -> bool {
        matches!(self, Self::VersionMismatch | Self::ModeMismatch)
    }

    /// What a dropped connection with a request in flight should do: replay
    /// it on a new connection, as `handleConnectionError` does.
    pub(crate) fn is_connection_loss(&self) -> bool {
        matches!(self, Self::ConnectionClosed)
            || matches!(self, Self::Io(e) if e.kind() == io::ErrorKind::UnexpectedEof)
    }

    /// A read or write failure, which leaves the socket unusable.
    pub(crate) fn breaks_connection(&self) -> bool {
        matches!(
            self,
            Self::Io(_)
                | Self::Framing(_)
                | Self::ConnectionClosed
                | Self::Timeout(_)
                | Self::Connect { .. }
        )
    }

    pub(crate) fn from_io_on(socket_path: &std::path::Path, error: io::Error) -> Self {
        Self::Connect {
            failure: ConnectFailure::of(&error),
            socket_path: socket_path.to_path_buf(),
            message: error.to_string(),
        }
    }
}

pub type Result<T> = std::result::Result<T, DaemonClientError>;

impl From<FrameError> for DaemonClientError {
    fn from(error: FrameError) -> Self {
        match error {
            FrameError::Io(e) => Self::Io(e),
            FrameError::Framing(message) => Self::Framing(message),
            FrameError::Deserialize { message, tail } => Self::Deserialize { message, tail },
        }
    }
}

fn daemon_error_message(error: &str) -> String {
    serde_json::from_str::<serde_json::Value>(error)
        .ok()
        .and_then(|value| error_message(&value))
        .unwrap_or_else(|| error.to_string())
}

/// The `message` of an error the daemon sent, when it has one.
pub(crate) fn error_message(error: &serde_json::Value) -> Option<String> {
    error.get("message")?.as_str().map(str::to_string)
}
