use std::ffi::OsString;
use std::io;
use std::path::{Path, PathBuf};
use std::process::Command;

use crate::local_nx;

/// Runs the workspace's JS CLI with `args`. Returns only when it did not start.
pub fn run(args: Vec<OsString>) -> String {
    let cwd = match std::env::current_dir() {
        Ok(cwd) => cwd,
        Err(e) => return format!("Could not read the current directory: {e}"),
    };
    let explicit_root = std::env::var_os("NX_WORKSPACE_ROOT_PATH")
        .filter(|root| !root.is_empty())
        .map(PathBuf::from);

    let bin = match local_nx::find(&cwd, explicit_root.as_deref()) {
        Ok(bin) => bin,
        Err(missing) => return missing.to_string(),
    };

    let error = become_node(&bin, args);
    if error.kind() == io::ErrorKind::NotFound {
        "This command needs Node.js, and no `node` was found on the PATH.".to_string()
    } else {
        format!("Could not start Node.js: {error}")
    }
}

/// Node replaces this process, so its exit code and signals need no forwarding.
#[cfg(unix)]
fn become_node(bin: &Path, args: Vec<OsString>) -> io::Error {
    use std::os::unix::process::CommandExt;

    Command::new("node").arg(bin).args(args).exec()
}

#[cfg(windows)]
fn become_node(bin: &Path, args: Vec<OsString>) -> io::Error {
    use winapi::um::consoleapi::SetConsoleCtrlHandler;

    // The console sends Ctrl+C to node as well, which decides when to exit. A
    // null handler would be inherited by node and make it ignore Ctrl+C.
    unsafe { SetConsoleCtrlHandler(Some(ignore_ctrl_c), 1) };

    let mut child = match Command::new("node").arg(bin).args(args).spawn() {
        Ok(child) => child,
        Err(e) => return e,
    };
    let _job = windows_job::kill_with_this_process(&child);
    match child.wait() {
        Ok(status) => std::process::exit(status.code().unwrap_or(1)),
        Err(e) => e,
    }
}

#[cfg(windows)]
unsafe extern "system" fn ignore_ctrl_c(event: u32) -> i32 {
    use winapi::um::wincon::{CTRL_BREAK_EVENT, CTRL_C_EVENT};

    (event == CTRL_C_EVENT || event == CTRL_BREAK_EVENT) as i32
}

#[cfg(windows)]
mod windows_job {
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use std::process::Child;
    use winapi::um::jobapi2::{
        AssignProcessToJobObject, CreateJobObjectW, SetInformationJobObject,
    };
    use winapi::um::winnt::{
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
    };

    /// Windows closes the returned job when this process dies, which ends
    /// `child`. Processes `child` starts are outside the job, so the daemon
    /// outlives the command.
    pub fn kill_with_this_process(child: &Child) -> Option<OwnedHandle> {
        unsafe {
            let job = CreateJobObjectW(std::ptr::null_mut(), std::ptr::null());
            if job.is_null() {
                return None;
            }
            let job = OwnedHandle::from_raw_handle(job.cast());

            let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
            limits.BasicLimitInformation.LimitFlags =
                JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK;
            let configured = SetInformationJobObject(
                job.as_raw_handle().cast(),
                JobObjectExtendedLimitInformation,
                (&raw mut limits).cast(),
                size_of_val(&limits) as u32,
            );
            if configured == 0 {
                return None;
            }

            AssignProcessToJobObject(job.as_raw_handle().cast(), child.as_raw_handle().cast());
            Some(job)
        }
    }
}
