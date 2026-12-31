use std::fmt;

use crate::native::ipc::value::DaemonValue;

/// Lets `isolation/native-isolated-plugin.ts` tell failures apart, and mark
/// the ones that kept a worker from starting.
#[napi(string_enum = "UPPER_SNAKE")]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IsolatedPluginClientErrorCode {
    PluginWorkerExitedBeforeConnect,
    PluginWorkerConnectRefused,
    PluginWorkerStartFailed,
    PluginWorkerExited,
    PluginWorkerFraming,
    PluginWorkerTimeout,
    PluginWorkerUnexpectedResult,
    PluginWorkerNotConnected,
    PluginWorkerLifecycle,
    PluginWorkerIo,
}

/// How a worker process ended.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkerExit {
    pub code: Option<i32>,
    pub signal: Option<String>,
}

impl WorkerExit {
    pub fn of(status: std::io::Result<std::process::ExitStatus>) -> Self {
        let Ok(status) = status else {
            return Self {
                code: None,
                signal: None,
            };
        };
        Self {
            code: status.code(),
            signal: signal_name(&status),
        }
    }
}

#[cfg(unix)]
fn signal_name(status: &std::process::ExitStatus) -> Option<String> {
    use std::os::unix::process::ExitStatusExt;
    let signal = status.signal()?;
    Some(match nix::sys::signal::Signal::try_from(signal) {
        Ok(signal) => signal.as_str().to_string(),
        Err(_) => signal.to_string(),
    })
}

#[cfg(not(unix))]
fn signal_name(_: &std::process::ExitStatus) -> Option<String> {
    None
}

/// `describeWorkerExit`: an outside kill names its signal, and SIGKILL is
/// what an out-of-memory kill looks like.
impl fmt::Display for WorkerExit {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        match (&self.signal, self.code) {
            (Some(signal), _) if signal == "SIGKILL" => {
                write!(f, "(killed by {signal}, commonly an out-of-memory kill)")
            }
            (Some(signal), _) => write!(f, "(killed by {signal})"),
            (None, Some(code)) => write!(f, "(exit code {code})"),
            (None, None) => f.write_str("(no exit code or signal reported)"),
        }
    }
}

#[derive(Debug, Clone, thiserror::Error)]
pub enum IsolatedPluginClientError {
    #[error("Plugin worker for \"{name}\" exited {exit} before the connection was established.")]
    ExitedBeforeConnect { name: String, exit: WorkerExit },
    #[error(
        "The operating system refused the connection to the plugin worker for \"{name}\" ({detail})."
    )]
    ConnectRefused { name: String, detail: String },
    #[error("Failed to start plugin worker for plugin {name}")]
    StartFailed { name: String },
    #[error("Plugin worker \"{name}\" exited unexpectedly {exit}.")]
    Exited { name: String, exit: WorkerExit },
    #[error("{0}")]
    Framing(String),
    #[error("{0}")]
    Timeout(String),
    #[error("{0}")]
    UnexpectedResult(String),
    #[error("The plugin worker socket is not connected")]
    NotConnected,
    #[error("Nx could not choose a socket path for the plugin worker for \"{name}\": {detail}")]
    SocketPath { name: String, detail: String },
    #[error("{0}")]
    Lifecycle(String),
    #[error("{0}")]
    Io(String),
}

impl IsolatedPluginClientError {
    pub fn code(&self) -> IsolatedPluginClientErrorCode {
        use IsolatedPluginClientErrorCode as Code;
        match self {
            Self::ExitedBeforeConnect { .. } => Code::PluginWorkerExitedBeforeConnect,
            Self::ConnectRefused { .. } => Code::PluginWorkerConnectRefused,
            Self::StartFailed { .. } | Self::SocketPath { .. } => Code::PluginWorkerStartFailed,
            Self::Exited { .. } => Code::PluginWorkerExited,
            Self::Framing(_) => Code::PluginWorkerFraming,
            Self::Timeout(_) => Code::PluginWorkerTimeout,
            Self::UnexpectedResult(_) => Code::PluginWorkerUnexpectedResult,
            Self::NotConnected => Code::PluginWorkerNotConnected,
            Self::Lifecycle(_) => Code::PluginWorkerLifecycle,
            Self::Io(_) => Code::PluginWorkerIo,
        }
    }

    pub fn exit(&self) -> Option<&WorkerExit> {
        match self {
            Self::ExitedBeforeConnect { exit, .. } | Self::Exited { exit, .. } => Some(exit),
            _ => None,
        }
    }
}

/// Why a call failed: the client could not get an answer, or the worker
/// answered with the error its plugin threw.
#[derive(Debug, Clone)]
pub enum Failure {
    Client(IsolatedPluginClientError),
    Worker(DaemonValue),
}

impl From<IsolatedPluginClientError> for Failure {
    fn from(error: IsolatedPluginClientError) -> Self {
        Self::Client(error)
    }
}

impl Failure {
    #[cfg(test)]
    pub fn client(&self) -> Option<&IsolatedPluginClientError> {
        match self {
            Self::Client(error) => Some(error),
            Self::Worker(_) => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn exit(code: Option<i32>, signal: Option<&str>) -> String {
        WorkerExit {
            code,
            signal: signal.map(str::to_string),
        }
        .to_string()
    }

    #[test]
    fn describes_an_exit_as_describe_worker_exit_does() {
        assert_eq!(
            exit(None, Some("SIGKILL")),
            "(killed by SIGKILL, commonly an out-of-memory kill)"
        );
        assert_eq!(exit(None, Some("SIGTERM")), "(killed by SIGTERM)");
        assert_eq!(exit(Some(1), None), "(exit code 1)");
        assert_eq!(exit(None, None), "(no exit code or signal reported)");
    }
}
