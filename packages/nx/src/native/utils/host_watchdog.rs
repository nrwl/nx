//! Ends a plugin worker whose host has exited. Every exit the worker has in JS
//! needs its main thread, which a plugin stuck in synchronous work never
//! yields, so this waits on a native thread of its own.

use std::thread;

/// Once the process `host_pid` has exited, removes `socket_path` and kills this
/// process.
#[napi]
pub fn exit_when_host_exits(host_pid: u32, socket_path: String) -> napi::Result<()> {
    let wait_for_host = wait_for_exit(host_pid)?;
    thread::Builder::new()
        .name("nx-host-watchdog".into())
        .stack_size(64 * 1024)
        .spawn(move || {
            wait_for_host();
            let _ = std::fs::remove_file(&socket_path);
            kill_self();
        })
        .map(|_| ())
        .map_err(|e| napi::Error::from_reason(format!("could not watch the host process: {e}")))
}

#[cfg(unix)]
const CHECK_INTERVAL: std::time::Duration = std::time::Duration::from_secs(1);

#[cfg(unix)]
fn wait_for_exit(host_pid: u32) -> napi::Result<impl FnOnce() + Send> {
    use nix::unistd::{Pid, getppid};

    // 0 would test the whole process group, and so never report the host gone.
    let host = i32::try_from(host_pid)
        .ok()
        .filter(|pid| *pid > 0)
        .map(Pid::from_raw)
        .ok_or_else(|| napi::Error::from_reason(format!("invalid host pid {host_pid}")))?;
    let parent = getppid();
    Ok(move || {
        while !host_is_gone(parent, host) {
            thread::sleep(CHECK_INTERVAL);
        }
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

#[cfg(unix)]
fn kill_self() {
    use nix::sys::signal::{Signal, kill};

    let _ = kill(nix::unistd::Pid::this(), Signal::SIGKILL);
}

#[cfg(windows)]
fn wait_for_exit(host_pid: u32) -> napi::Result<impl FnOnce() + Send> {
    use winapi::um::processthreadsapi::OpenProcess;
    use winapi::um::synchapi::WaitForSingleObject;
    use winapi::um::winbase::INFINITE;
    use winapi::um::winnt::{HANDLE, SYNCHRONIZE};

    // A handle, unlike a pid, cannot come to name another process.
    let handle = unsafe { OpenProcess(SYNCHRONIZE, 0, host_pid) };
    if handle.is_null() {
        return Err(napi::Error::from_reason(format!(
            "could not open the host process {host_pid}: {}",
            std::io::Error::last_os_error()
        )));
    }
    // HANDLE is a raw pointer, which is not Send.
    let handle = handle as usize;
    Ok(move || unsafe {
        WaitForSingleObject(handle as HANDLE, INFINITE);
    })
}

#[cfg(windows)]
fn kill_self() {
    use winapi::um::processthreadsapi::{GetCurrentProcess, TerminateProcess};

    unsafe {
        TerminateProcess(GetCurrentProcess(), 1);
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use nix::unistd::{Pid, getppid};
    use std::process::Command;

    #[test]
    fn host_is_gone_once_the_host_exits() {
        let mut host = Command::new("sleep").arg("30").spawn().unwrap();
        let host_pid = Pid::from_raw(host.id() as i32);

        assert!(!host_is_gone(getppid(), host_pid));

        host.kill().unwrap();
        host.wait().unwrap();
        assert!(host_is_gone(getppid(), host_pid));
    }

    #[test]
    fn host_is_gone_once_this_process_is_reparented() {
        let me = Pid::this();
        assert!(!host_is_gone(getppid(), me));
        assert!(host_is_gone(Pid::from_raw(getppid().as_raw() + 1), me));
    }

    #[test]
    fn refuses_a_pid_that_names_more_than_one_process() {
        for pid in [0, u32::MAX] {
            assert!(wait_for_exit(pid).is_err());
        }
    }
}
