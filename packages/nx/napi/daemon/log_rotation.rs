use nx_core::daemon::log_rotation;

/// Keeps the daemon's log bounded for as long as this process runs. When the
/// log passes 10 MB, its last 10 MB moves to `<logFile>.old`.
#[napi]
pub fn start_daemon_log_rotation(log_file: String) {
    log_rotation::start_daemon_log_rotation(log_file.into());
}
