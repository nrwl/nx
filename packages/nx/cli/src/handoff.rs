use std::ffi::{OsStr, OsString};
use std::io;
use std::path::Path;
use std::process::Command;

use nx_core::utils::workspace_root::workspace_root;

use crate::local_nx;

/// Runs the workspace's JS CLI with `args`. Returns only when it did not start.
pub fn run(args: Vec<OsString>) -> String {
    let root = match workspace_root() {
        Ok(root) => root,
        Err(missing) => return missing.to_string(),
    };
    let bin = match local_nx::find(root) {
        Ok(bin) => bin,
        Err(missing) => return missing.to_string(),
    };

    let configured = std::env::var_os("NX_NODE_BIN").filter(|node| !node.is_empty());
    let node = configured.as_deref().unwrap_or("node".as_ref());
    let error = become_node(node, &bin, args);
    match configured {
        Some(node) => format!(
            "Could not start \"{}\", which NX_NODE_BIN names: {error}",
            node.display()
        ),
        None if error.kind() == io::ErrorKind::NotFound => {
            "This command needs Node.js, and no `node` was found on the PATH. Set NX_NODE_BIN to use one from elsewhere.".to_string()
        }
        None => format!("Could not start Node.js: {error}"),
    }
}

/// Node replaces this process, so its exit code and signals need no forwarding.
#[cfg(unix)]
fn become_node(node: &OsStr, bin: &Path, args: Vec<OsString>) -> io::Error {
    use std::os::unix::process::CommandExt;

    Command::new(node).arg(bin).args(args).exec()
}

#[cfg(windows)]
fn become_node(node: &OsStr, bin: &Path, args: Vec<OsString>) -> io::Error {
    use winapi::um::consoleapi::SetConsoleCtrlHandler;

    // The console sends Ctrl+C to node as well, which decides when to exit. A
    // null handler would be inherited by node and make it ignore Ctrl+C.
    unsafe { SetConsoleCtrlHandler(Some(ignore_ctrl_c), 1) };

    let mut child = match Command::new(node).arg(bin).args(args).spawn() {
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
