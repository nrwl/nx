//! Starting, checking on and stopping the daemon, as `server.ts`,
//! `restart-checks.ts` and `shutdown-utils.ts` do for the TS server.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use crate::daemon::discovery::{process_id, server_process_json};

use super::state::State;
use super::{ServerOptions, log};

/// Matches `SERVER_INACTIVITY_TIMEOUT_MS`.
const INACTIVITY_TIMEOUT: Duration = Duration::from_secs(3 * 60 * 60);
const CHECK_INTERVAL: Duration = Duration::from_millis(20);
const LOCK_FILES: [&str; 5] = [
    "package-lock.json",
    "yarn.lock",
    "pnpm-lock.yaml",
    "bun.lockb",
    "bun.lock",
];

/// The process file, workspace-relative, so the watch admits it although it
/// sits under the ignored workspace data directory.
pub fn relative_server_process(options: &ServerOptions) -> String {
    let path = server_process_json(&options.daemon_dir);
    path.strip_prefix(&options.args.workspace_root)
        .unwrap_or(&path)
        .to_string_lossy()
        .replace('\\', "/")
}

pub fn write_process_json(options: &ServerOptions) -> std::io::Result<()> {
    let contents = serde_json::json!({
        "processId": std::process::id(),
        "socketPath": options.socket_path.display().to_string(),
        "nxVersion": options.args.nx_version,
        "nativeExperiment": true,
    });
    // Renamed into place, so a client never reads half of it.
    let path = server_process_json(&options.daemon_dir);
    let tmp = path.with_extension(format!("json.{}", std::process::id()));
    std::fs::write(&tmp, format!("{contents}\n"))?;
    std::fs::rename(&tmp, &path).inspect_err(|_| {
        let _ = std::fs::remove_file(&tmp);
    })
}

/// Deletes the process file only while it still names this process.
pub fn delete_process_json(options: &ServerOptions) {
    if process_id(&options.daemon_dir) == Some(std::process::id()) {
        let _ = std::fs::remove_file(server_process_json(&options.daemon_dir));
    }
}

/// Feeds the watch's changes and events to the state. The context calls the
/// change sink on its watch thread, which must not take the changes, so a
/// thread of ours takes them in order.
pub fn subscribe_to_workspace(state: &Arc<State>) {
    let (tx, rx) = std::sync::mpsc::channel::<crate::workspace::context::PendingChanges>();
    {
        let state = Arc::clone(state);
        std::thread::Builder::new()
            .name("nx-daemon-changes".into())
            .spawn(move || {
                for pending in rx {
                    state.take_and_forward(|| pending.take());
                }
            })
            .expect("the changes thread starts");
    }
    {
        let state = Arc::clone(state);
        state
            .clone()
            .context()
            .on_changes(Arc::new(move |result| match result {
                Ok(pending) => {
                    let _ = tx.send(pending);
                }
                Err(message) => state.record_watcher_error(message),
            }));
    }
    {
        let state = Arc::clone(state);
        let process_file = relative_server_process(&state.options);
        state
            .clone()
            .context()
            .on_watch_events(Arc::new(move |result| match result {
                Ok(events) => {
                    if events.iter().any(|event| event.path == process_file)
                        && process_id(&state.options.daemon_dir) != Some(std::process::id())
                    {
                        state.shutdown("this process is no longer the current daemon (native)");
                        return;
                    }
                    state.forward_watch_events(events);
                }
                Err(message) => state.record_watcher_error(message),
            }));
    }
}

/// What a file's stat says, to skip hashing it when nothing changed.
fn signature(path: &Path) -> Option<(SystemTime, u64)> {
    let metadata = std::fs::metadata(path).ok()?;
    Some((metadata.modified().ok()?, metadata.len()))
}

struct Watched {
    paths: Vec<PathBuf>,
    signature: Vec<Option<(SystemTime, u64)>>,
}

impl Watched {
    fn new(paths: Vec<PathBuf>) -> Self {
        let signature = paths.iter().map(|path| signature(path)).collect();
        Self { paths, signature }
    }

    /// Whether any file's stat changed since the last call.
    fn changed(&mut self) -> bool {
        let signature: Vec<_> = self.paths.iter().map(|path| signature(path)).collect();
        if signature == self.signature {
            return false;
        }
        self.signature = signature;
        true
    }
}

fn lock_files_hash(paths: &[PathBuf]) -> String {
    paths
        .iter()
        .filter_map(|path| std::fs::read(path).ok())
        .map(|contents| crate::hasher::hash(&contents))
        .collect::<Vec<_>>()
        .join("|")
}

fn installed_nx_version(package_json: &Path) -> Option<String> {
    let contents = std::fs::read(package_json).ok()?;
    let json: serde_json::Value = serde_json::from_slice(&contents).ok()?;
    json.get("version")?.as_str().map(str::to_string)
}

/// Every 20ms: is this still the recorded daemon, did the installed nx
/// change, did a lock file change, and has it been idle too long.
pub fn spawn_checks(state: Arc<State>) {
    tokio::spawn(async move {
        let options = &state.options;
        let root = Path::new(&options.args.workspace_root);
        let lock_paths: Vec<PathBuf> = LOCK_FILES.iter().map(|file| root.join(file)).collect();
        let mut lock_files = Watched::new(lock_paths.clone());
        let lock_hash = lock_files_hash(&lock_paths);
        let mut installed = options
            .args
            .installed_nx_package_json
            .clone()
            .map(|path| Watched::new(vec![path]));
        let mut interval = tokio::time::interval(CHECK_INTERVAL);
        loop {
            interval.tick().await;
            if process_id(&options.daemon_dir) != Some(std::process::id()) {
                return state.shutdown("this process is no longer the current daemon (native)");
            }
            if let Some(installed) = installed.as_mut()
                && installed.changed()
                && installed_nx_version(&installed.paths[0]).as_deref()
                    != Some(options.args.nx_version.as_str())
            {
                return state.shutdown("NX_VERSION_CHANGED");
            }
            if lock_files.changed() {
                let hash = lock_files_hash(&lock_paths);
                if hash != lock_hash {
                    log(format!(
                        "[Server] lock file hash changed! old={lock_hash}, new={hash}"
                    ));
                    relaunch(options);
                    return state.shutdown("LOCK_FILES_CHANGED");
                }
            }
            if state.idle_for() >= INACTIVITY_TIMEOUT {
                if state.has_listeners() {
                    log(
                        "There are open file watchers or project graph listeners. Resetting inactivity timer.",
                    );
                    state.touch();
                } else {
                    return state.shutdown(format!(
                        "{}ms of inactivity",
                        INACTIVITY_TIMEOUT.as_millis()
                    ));
                }
            }
        }
    });
}

/// Starts a replacement daemon before this one stops, as the TS server does
/// when the lock files change.
fn relaunch(options: &ServerOptions) {
    delete_process_json(options);
    let Some((program, args)) = options.args.relaunch.split_first() else {
        return;
    };
    let launcher = crate::daemon::launcher::DaemonLauncher {
        program: PathBuf::from(program),
        copy_to: None,
        args: args.to_vec(),
        cwd: PathBuf::from(&options.args.workspace_root),
        log_file: options.daemon_dir.join("daemon.log"),
    };
    match launcher.spawn(None, &options.daemon_dir) {
        Ok(child) => log(format!("Started a new daemon (pid {})", child.id())),
        Err(e) => log(format!("Could not start a new daemon: {e}")),
    }
}

pub fn spawn_signal_handlers(state: Arc<State>) {
    // Tests run the server inside the test process, whose signals are cargo's.
    if cfg!(test) {
        return;
    }
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        for (kind, name) in [
            (SignalKind::interrupt(), "SIGINT"),
            (SignalKind::terminate(), "SIGTERM"),
            (SignalKind::hangup(), "SIGHUP"),
        ] {
            let state = Arc::clone(&state);
            if let Ok(mut stream) = signal(kind) {
                tokio::spawn(async move {
                    stream.recv().await;
                    state.shutdown(format!("received process {name}"));
                });
            }
        }
    }
    #[cfg(windows)]
    tokio::spawn(async move {
        if tokio::signal::ctrl_c().await.is_ok() {
            state.shutdown("received process SIGINT");
        }
    });
}

/// Closes the daemon to new clients first, as the TS daemon does, then lets
/// the host clean up and replies already queued reach their clients.
pub async fn stop(state: &State, reason: &str) {
    delete_process_json(&state.options);
    if !cfg!(windows) {
        let _ = std::fs::remove_file(&state.options.socket_path);
    }
    if let Some(host) = state.stop_host(reason) {
        host.wait_or_kill().await;
    }
    // Lets replies queued before the stop reach their clients.
    tokio::time::sleep(Duration::from_millis(50)).await;
    state.context().stop_watching();
    log(format!("Server stopped because: \"{reason}\""));
}

/// The current time as `toISOString` writes it.
pub fn iso_now() -> String {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    let secs = now.as_secs() as i64;
    let (days, rem) = (secs.div_euclid(86_400), secs.rem_euclid(86_400));
    // Howard Hinnant's days-to-civil.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{:03}Z",
        rem / 3_600,
        rem % 3_600 / 60,
        rem % 60,
        now.subsec_millis()
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn iso_now_has_the_to_iso_string_shape() {
        let now = iso_now();
        assert_eq!(now.len(), "2026-12-15T10:00:00.000Z".len(), "{now}");
        assert!(now.starts_with("20") && now.ends_with('Z'), "{now}");
    }
}
