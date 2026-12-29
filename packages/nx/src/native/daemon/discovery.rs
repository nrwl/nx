//! Finding and dialing the daemon: `daemon/cache.ts` and `connectToDaemonSocket`.

use interprocess::local_socket::{
    GenericFilePath, ToFsName,
    tokio::{Stream, prelude::*},
};
use serde::Deserialize;
use std::path::{Path, PathBuf};

use super::error::{ConnectFailure, DaemonClientError, Result};

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DaemonProcessJson {
    process_id: Option<u32>,
    socket_path: Option<String>,
    nx_version: Option<String>,
    native_experiment: Option<bool>,
}

pub fn server_process_json(daemon_dir: &Path) -> PathBuf {
    daemon_dir.join("server-process.json")
}

fn read(daemon_dir: &Path) -> Option<DaemonProcessJson> {
    let contents = std::fs::read(server_process_json(daemon_dir)).ok()?;
    serde_json::from_slice(&contents).ok()
}

/// The recorded daemon's socket, refusing a daemon on another nx version or
/// on the other side of `NX_NATIVE_EXPERIMENT`, as `daemon/cache.ts` does. A
/// record from before the flag has no mode and ran without it. The mode is
/// passed in rather than read here: this runs on tokio threads, where
/// `getenv` can race a JS `process.env` write.
pub fn socket_path(
    daemon_dir: &Path,
    nx_version: &str,
    native_experiment: bool,
) -> Result<PathBuf> {
    let Some(process) = read(daemon_dir) else {
        return Err(DaemonClientError::NotRunning);
    };
    if process.nx_version.as_deref() != Some(nx_version) {
        tracing::debug!(
            "[Cache] Version mismatch: daemon={:?}, client={nx_version}",
            process.nx_version
        );
        return Err(DaemonClientError::VersionMismatch);
    }
    let daemon_native_experiment = process.native_experiment.unwrap_or(false);
    if daemon_native_experiment != native_experiment {
        tracing::debug!(
            "[Cache] NX_NATIVE_EXPERIMENT mismatch: daemon={daemon_native_experiment}, client={native_experiment}"
        );
        return Err(DaemonClientError::ModeMismatch);
    }
    match process.socket_path {
        Some(path) if !path.is_empty() => Ok(PathBuf::from(path)),
        _ => Err(DaemonClientError::NotRunning),
    }
}

/// The recorded daemon's pid, whatever version it runs.
pub fn process_id(daemon_dir: &Path) -> Option<u32> {
    read(daemon_dir)?.process_id
}

/// Dials the socket only if its directory is ours and owner-only and every
/// level above it is safe, as `connectToDaemonSocket` does.
pub async fn dial(socket_path: &Path) -> Result<Stream> {
    #[cfg(unix)]
    judge_socket_dir(socket_path)?;
    let name = socket_path
        .to_fs_name::<GenericFilePath>()
        .map_err(|e| DaemonClientError::from_io_on(socket_path, e))?;
    Stream::connect(name)
        .await
        .map_err(|e| DaemonClientError::from_io_on(socket_path, e))
}

#[cfg(unix)]
fn judge_socket_dir(socket_path: &Path) -> Result<()> {
    use crate::native::utils::owned_dir::{
        DirRefusal, describe_refusal, is_owned_private_dir, is_safe_ancestry,
    };

    let Some(dir) = socket_path
        .parent()
        .filter(|dir| !dir.as_os_str().is_empty())
    else {
        return Err(DaemonClientError::Connect {
            failure: ConnectFailure::NotFound,
            socket_path: socket_path.to_path_buf(),
            message: format!("{} has no directory to judge", socket_path.display()),
        });
    };
    is_safe_ancestry(dir.parent().unwrap_or(dir))
        .and_then(|()| is_owned_private_dir(dir))
        .map_err(|refusal| {
            // `connectToDaemonSocket` fails with the directory's errno when it
            // cannot be inspected, and ENOENT otherwise.
            let failure = match &refusal {
                DirRefusal::NotInspectable {
                    code: Some(code), ..
                } if code == "EACCES" || code == "EPERM" => ConnectFailure::PermissionDenied,
                DirRefusal::NotInspectable {
                    code: Some(code), ..
                } if code != "ENOENT" => ConnectFailure::Other,
                _ => ConnectFailure::NotFound,
            };
            DaemonClientError::Connect {
                failure,
                socket_path: socket_path.to_path_buf(),
                message: describe_refusal(&refusal),
            }
        })
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use serde_json::json;
    use tempfile::TempDir;

    fn record(dir: &Path, record: serde_json::Value) {
        std::fs::write(server_process_json(dir), record.to_string()).unwrap();
    }

    #[test]
    fn reads_the_socket_of_a_daemon_in_this_mode() {
        let temp = TempDir::new().unwrap();
        record(
            temp.path(),
            json!({ "processId": 7, "socketPath": "/s/d.sock", "nxVersion": "1.0.0", "nativeExperiment": false }),
        );

        assert_eq!(
            socket_path(temp.path(), "1.0.0", false).unwrap(),
            PathBuf::from("/s/d.sock")
        );
        assert_eq!(process_id(temp.path()), Some(7));
    }

    #[test]
    fn refuses_a_daemon_on_another_version() {
        let temp = TempDir::new().unwrap();
        record(
            temp.path(),
            json!({ "socketPath": "/s/d.sock", "nxVersion": "2.0.0", "nativeExperiment": false }),
        );
        assert!(matches!(
            socket_path(temp.path(), "1.0.0", false),
            Err(DaemonClientError::VersionMismatch)
        ));
    }

    #[test]
    fn refuses_a_daemon_on_the_other_mode() {
        let temp = TempDir::new().unwrap();
        for (daemon, client) in [(true, false), (false, true)] {
            record(
                temp.path(),
                json!({ "socketPath": "/s/d.sock", "nxVersion": "1.0.0", "nativeExperiment": daemon }),
            );
            assert!(matches!(
                socket_path(temp.path(), "1.0.0", client),
                Err(DaemonClientError::ModeMismatch)
            ));
        }
    }

    #[test]
    fn reads_a_record_without_a_mode_as_running_without_the_flag() {
        let temp = TempDir::new().unwrap();
        record(
            temp.path(),
            json!({ "socketPath": "/s/d.sock", "nxVersion": "1.0.0" }),
        );
        assert_eq!(
            socket_path(temp.path(), "1.0.0", false).unwrap(),
            PathBuf::from("/s/d.sock")
        );
        assert!(matches!(
            socket_path(temp.path(), "1.0.0", true),
            Err(DaemonClientError::ModeMismatch)
        ));
    }

    #[test]
    fn reports_no_daemon_without_a_readable_record() {
        let temp = TempDir::new().unwrap();
        assert!(matches!(
            socket_path(temp.path(), "1.0.0", false),
            Err(DaemonClientError::NotRunning)
        ));
        std::fs::write(server_process_json(temp.path()), "{").unwrap();
        assert!(matches!(
            socket_path(temp.path(), "1.0.0", false),
            Err(DaemonClientError::NotRunning)
        ));
    }

    #[tokio::test]
    async fn refuses_a_socket_path_with_no_directory() {
        assert!(matches!(
            dial(Path::new("d.sock")).await.unwrap_err(),
            DaemonClientError::Connect {
                failure: ConnectFailure::NotFound,
                ..
            }
        ));
        assert!(matches!(
            dial(Path::new("/")).await.unwrap_err(),
            DaemonClientError::Connect {
                failure: ConnectFailure::NotFound,
                ..
            }
        ));
    }

    #[tokio::test]
    async fn refuses_a_socket_other_users_can_reach() {
        use std::os::unix::fs::PermissionsExt;
        let temp = TempDir::new().unwrap();
        let dir = temp.path().join("s");
        std::fs::create_dir(&dir).unwrap();
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o755)).unwrap();

        let error = dial(&dir.join("d.sock")).await.unwrap_err();

        assert!(matches!(
            error,
            DaemonClientError::Connect { failure: ConnectFailure::NotFound, ref message, .. }
                if message.contains("reachable by other users")
        ));
    }
}
