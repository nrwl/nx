//! Bounds the size of the daemon's log file.

use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::thread;
use std::time::Duration;

use tracing::{trace, warn};

const MAX_LOG_SIZE: u64 = 10 * 1024 * 1024;
const CHECK_INTERVAL: Duration = Duration::from_secs(10);

/// Keeps the daemon's log bounded for as long as this process runs. When the
/// log passes 10 MB, its last 10 MB moves to `<logFile>.old`.
#[napi]
pub fn start_daemon_log_rotation(log_file: String) {
    start(log_file.into(), MAX_LOG_SIZE, CHECK_INTERVAL);
}

fn start(log_file: PathBuf, max_size: u64, interval: Duration) {
    let rotate = move || {
        if let Err(error) = rotate_if_too_large(&log_file, max_size) {
            trace!(%error, "could not rotate {}", log_file.display());
        }
    };
    rotate();
    let spawned = thread::Builder::new()
        .name("nx-daemon-log".into())
        .spawn(move || {
            loop {
                thread::sleep(interval);
                rotate();
            }
        });
    if let Err(error) = spawned {
        warn!(%error, "the daemon log is not bounded while this daemon runs");
    }
}

fn rotate_if_too_large(log_file: &Path, max_size: u64) -> io::Result<()> {
    let size = fs::metadata(log_file)?.len();
    if size <= max_size {
        return Ok(());
    }
    move_tail_aside(log_file, size, max_size)
}

fn move_tail_aside(log_file: &Path, size: u64, max_size: u64) -> io::Result<()> {
    let mut tail = Vec::new();
    let mut log = File::open(log_file)?;
    log.seek(SeekFrom::Start(size - max_size))?;
    log.take(max_size).read_to_end(&mut tail)?;
    if (tail.len() as u64) < max_size {
        // Another daemon rotated the log after `size` was read, so the old log
        // already holds the tail.
        return Ok(());
    }

    let mut old_log = log_file.as_os_str().to_owned();
    old_log.push(".old");
    let written = fs::write(old_log, tail);

    // Truncated in place because running processes hold the file open for
    // append, and a rename would leave them writing to the renamed file.
    OpenOptions::new().write(true).open(log_file)?.set_len(0)?;
    written
}

#[cfg(test)]
mod tests {
    use std::io::Write;
    use std::time::Instant;

    use tempfile::TempDir;

    use super::*;

    const MAX: u64 = 8;

    fn log_with(content: &str) -> (TempDir, PathBuf, PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let log = dir.path().join("daemon.log");
        let old_log = dir.path().join("daemon.log.old");
        fs::write(&log, content).unwrap();
        (dir, log, old_log)
    }

    #[test]
    fn a_log_at_the_limit_is_left_alone() {
        let (_dir, log, old_log) = log_with("12345678");

        rotate_if_too_large(&log, MAX).unwrap();

        assert_eq!(fs::read_to_string(&log).unwrap(), "12345678");
        assert!(!old_log.exists());
    }

    #[test]
    fn the_tail_of_an_oversized_log_replaces_the_old_log() {
        let (_dir, log, old_log) = log_with("dropped 12345678");
        fs::write(&old_log, "from an earlier rotation").unwrap();

        rotate_if_too_large(&log, MAX).unwrap();

        assert_eq!(fs::read_to_string(&log).unwrap(), "");
        assert_eq!(fs::read_to_string(&old_log).unwrap(), "12345678");
    }

    #[test]
    fn a_daemon_that_lost_the_race_to_rotate_keeps_both_logs() {
        let (_dir, log, old_log) = log_with("dropped 12345678");
        let stale_size = fs::metadata(&log).unwrap().len();
        rotate_if_too_large(&log, MAX).unwrap();

        move_tail_aside(&log, stale_size, MAX).unwrap();
        assert_eq!(fs::read_to_string(&old_log).unwrap(), "12345678");

        fs::write(&log, "new line\n").unwrap();
        move_tail_aside(&log, stale_size, MAX).unwrap();
        assert_eq!(fs::read_to_string(&log).unwrap(), "new line\n");
        assert_eq!(fs::read_to_string(&old_log).unwrap(), "12345678");
    }

    #[test]
    fn the_log_is_emptied_when_the_old_log_cannot_be_written() {
        let (_dir, log, old_log) = log_with("dropped 12345678");
        fs::create_dir(&old_log).unwrap();

        assert!(rotate_if_too_large(&log, MAX).is_err());

        assert_eq!(fs::read_to_string(&log).unwrap(), "");
    }

    #[test]
    fn an_oversized_log_is_rotated_before_start_returns() {
        let (_dir, log, old_log) = log_with("dropped 12345678");

        start(log, MAX, Duration::from_secs(3600));

        assert_eq!(fs::read_to_string(&old_log).unwrap(), "12345678");
    }

    #[test]
    fn the_log_is_rotated_while_a_writer_holds_it_open() {
        let (_dir, log, old_log) = log_with("");
        let mut writer = OpenOptions::new().append(true).open(&log).unwrap();
        start(log.clone(), MAX, Duration::from_millis(5));

        writer.write_all(b"dropped 12345678").unwrap();
        let deadline = Instant::now() + Duration::from_secs(10);
        while !old_log.exists() || fs::metadata(&log).unwrap().len() > 0 {
            assert!(Instant::now() < deadline, "the log was never rotated");
            thread::sleep(Duration::from_millis(5));
        }
        writer.write_all(b"after").unwrap();

        assert_eq!(fs::read_to_string(&old_log).unwrap(), "12345678");
        assert_eq!(fs::read_to_string(&log).unwrap(), "after");
    }
}
