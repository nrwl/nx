//! Ends a plugin worker whose host has exited. Every exit the worker has in JS
//! needs its main thread, which a plugin stuck in synchronous work never
//! yields, so this waits on a native thread of its own.

use std::thread;
use std::time::Duration;

/// Lets a worker that is not blocked exit by itself, so its exit handlers stop
/// the build tools it started. Matches `WORKER_EXIT_GRACE_MS` on the host.
const EXIT_GRACE: Duration = Duration::from_secs(5);

/// Once the process `host_pid` has exited, gives this process 5 seconds to exit
/// by itself, then removes `socket_path` and kills it.
#[napi]
pub fn exit_when_host_exits(host_pid: u32, socket_path: String) -> napi::Result<()> {
    if host_pid == 0 {
        return Err(napi::Error::from_reason("invalid host pid 0"));
    }
    let wait_for_host = wait_for_exit(host_pid)?;
    thread::Builder::new()
        .name("nx-host-watchdog".into())
        .stack_size(64 * 1024)
        .spawn(move || {
            if wait_for_host() {
                thread::sleep(EXIT_GRACE);
                let _ = std::fs::remove_file(&socket_path);
                kill_self();
            }
        })
        .map(|_| ())
        .map_err(|e| napi::Error::from_reason(format!("could not watch the host process: {e}")))
}

#[cfg(unix)]
const CHECK_INTERVAL: Duration = Duration::from_secs(1);

/// Returns a wait that ends, with true, once the host has exited.
#[cfg(unix)]
fn wait_for_exit(host_pid: u32) -> napi::Result<impl FnOnce() -> bool + Send> {
    use nix::unistd::{Pid, getppid};

    // Past i32::MAX it would wrap to a negative pid, which names a process group.
    let host = i32::try_from(host_pid)
        .map(Pid::from_raw)
        .map_err(|_| napi::Error::from_reason(format!("invalid host pid {host_pid}")))?;
    let parent = getppid();
    #[cfg(target_os = "linux")]
    let pidfd = pidfd::open(host.as_raw());
    Ok(move || {
        #[cfg(target_os = "linux")]
        match pidfd {
            pidfd::Host::Exited => return true,
            pidfd::Host::Watched(fd) if pidfd::wait(&fd) => return true,
            _ => {}
        }
        while !host_is_gone(parent, host) {
            thread::sleep(CHECK_INTERVAL);
        }
        true
    })
}

/// `parent` is checked as well because a killed host stays signalable until it
/// is reaped, while its children are reparented as it dies.
#[cfg(unix)]
fn host_is_gone(parent: nix::unistd::Pid, host: nix::unistd::Pid) -> bool {
    use nix::errno::Errno;
    use nix::sys::signal::kill;

    nix::unistd::getppid() != parent || kill(host, None) == Err(Errno::ESRCH)
}

/// A pidfd reports the host's exit even while a launcher between the two keeps
/// this worker's parent unchanged and nothing reaps the host, and it cannot
/// come to name another process.
#[cfg(target_os = "linux")]
mod pidfd {
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};

    pub enum Host {
        Exited,
        Watched(OwnedFd),
        /// Kernels before 5.3, or a seccomp filter, refuse pidfd_open.
        Unwatchable,
    }

    pub fn open(pid: i32) -> Host {
        let fd = unsafe { libc::syscall(libc::SYS_pidfd_open, pid, 0) };
        if fd >= 0 {
            return Host::Watched(unsafe { OwnedFd::from_raw_fd(fd as i32) });
        }
        match std::io::Error::last_os_error().raw_os_error() {
            Some(libc::ESRCH) => Host::Exited,
            _ => Host::Unwatchable,
        }
    }

    /// Blocks until the host exits; false if polling failed.
    pub fn wait(fd: &OwnedFd) -> bool {
        let mut pollfd = libc::pollfd {
            fd: fd.as_raw_fd(),
            events: libc::POLLIN,
            revents: 0,
        };
        loop {
            match unsafe { libc::poll(&mut pollfd, 1, -1) } {
                n if n > 0 => return pollfd.revents & (libc::POLLIN | libc::POLLHUP) != 0,
                0 => continue,
                _ if std::io::Error::last_os_error().raw_os_error() == Some(libc::EINTR) => {
                    continue;
                }
                _ => return false,
            }
        }
    }
}

#[cfg(unix)]
fn kill_self() {
    use nix::sys::signal::{Signal, kill};

    let _ = kill(nix::unistd::Pid::this(), Signal::SIGKILL);
}

/// Returns a wait that is true once the host has exited, and false if the wait
/// failed.
#[cfg(windows)]
fn wait_for_exit(host_pid: u32) -> napi::Result<impl FnOnce() -> bool + Send> {
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle, RawHandle};
    use winapi::shared::winerror::ERROR_INVALID_PARAMETER;
    use winapi::um::processthreadsapi::OpenProcess;
    use winapi::um::synchapi::WaitForSingleObject;
    use winapi::um::winbase::{INFINITE, WAIT_OBJECT_0};
    use winapi::um::winnt::{HANDLE, SYNCHRONIZE};

    // A handle, unlike a pid, cannot come to name another process.
    let handle = unsafe { OpenProcess(SYNCHRONIZE, 0, host_pid) };
    let host = if handle.is_null() {
        let error = std::io::Error::last_os_error();
        // What OpenProcess reports for a pid no process has.
        if error.raw_os_error() != Some(ERROR_INVALID_PARAMETER as i32) {
            return Err(napi::Error::from_reason(format!(
                "could not open the host process {host_pid}: {error}"
            )));
        }
        None
    } else {
        Some(unsafe { OwnedHandle::from_raw_handle(handle as RawHandle) })
    };
    Ok(move || match host {
        None => true,
        Some(host) => unsafe {
            WaitForSingleObject(host.as_raw_handle() as HANDLE, INFINITE) == WAIT_OBJECT_0
        },
    })
}

#[cfg(windows)]
fn kill_self() {
    use winapi::um::processthreadsapi::{GetCurrentProcess, TerminateProcess};

    unsafe {
        TerminateProcess(GetCurrentProcess(), 1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::{Child, Command};
    use std::sync::mpsc;

    fn start_host() -> Child {
        #[cfg(unix)]
        let host = Command::new("sleep").arg("30").spawn();
        #[cfg(windows)]
        let host = Command::new("cmd")
            .args(["/C", "ping", "-n", "30", "127.0.0.1"])
            .spawn();
        host.unwrap()
    }

    /// Runs `wait` with a deadline, so a broken watchdog fails instead of hanging.
    fn waits_out(wait: impl FnOnce() -> bool + Send + 'static, timeout: Duration) -> Option<bool> {
        let (tx, rx) = mpsc::channel();
        thread::spawn(move || {
            let _ = tx.send(wait());
        });
        rx.recv_timeout(timeout).ok()
    }

    #[test]
    fn waits_until_the_host_exits() {
        let mut host = start_host();
        let wait = wait_for_exit(host.id()).unwrap();
        let (tx, rx) = mpsc::channel();
        thread::spawn(move || {
            let _ = tx.send(wait());
        });

        assert!(rx.recv_timeout(Duration::from_millis(1500)).is_err());

        host.kill().unwrap();
        host.wait().unwrap();
        assert_eq!(rx.recv_timeout(Duration::from_secs(5)).ok(), Some(true));
    }

    #[test]
    fn a_host_gone_before_the_watch_starts_counts_as_exited() {
        let mut host = start_host();
        let pid = host.id();
        host.kill().unwrap();
        host.wait().unwrap();
        drop(host);

        let wait = wait_for_exit(pid).unwrap();
        assert_eq!(waits_out(wait, Duration::from_secs(5)), Some(true));
    }

    #[test]
    fn refuses_pid_zero() {
        assert!(exit_when_host_exits(0, String::new()).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn refuses_a_pid_that_would_name_a_process_group() {
        assert!(wait_for_exit(u32::MAX).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn host_is_gone_once_this_process_is_reparented() {
        use nix::unistd::{Pid, getppid};

        let me = Pid::this();
        assert!(!host_is_gone(getppid(), me));
        assert!(host_is_gone(Pid::from_raw(getppid().as_raw() + 1), me));
    }

    /// Under the Linux read-tracing launcher the worker's parent outlives the
    /// host, and a host whose own parent does not reap it stays a zombie.
    #[cfg(target_os = "linux")]
    #[test]
    fn sees_a_zombie_host_exit_on_linux() {
        if matches!(
            pidfd::open(std::process::id() as i32),
            pidfd::Host::Unwatchable
        ) {
            eprintln!("skipped: pidfd_open is unavailable here");
            return;
        }
        let mut host = start_host();
        let wait = wait_for_exit(host.id()).unwrap();
        let (tx, rx) = mpsc::channel();
        thread::spawn(move || {
            let _ = tx.send(wait());
        });
        // Killed but not reaped until the wait has answered.
        nix::sys::signal::kill(
            nix::unistd::Pid::from_raw(host.id() as i32),
            nix::sys::signal::Signal::SIGKILL,
        )
        .unwrap();

        let seen = rx.recv_timeout(Duration::from_secs(5)).ok();
        host.wait().unwrap();
        assert_eq!(seen, Some(true));
    }
}
