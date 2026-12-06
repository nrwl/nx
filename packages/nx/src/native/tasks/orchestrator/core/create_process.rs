//! `CreateProcessW` as libuv calls it, which std's `Command` cannot: the
//! window shown as `windowsHide` asks, inheriting only the child's own stdio,
//! and a kill-on-close job taken while the child is still suspended.

use std::collections::HashMap;
use std::ffi::OsStr;
use std::fs::File;
use std::io;
use std::mem::{size_of, zeroed};
use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle, RawHandle};
use std::os::windows::process::ExitStatusExt;
use std::process::ExitStatus;
use std::ptr::{null, null_mut};
use std::sync::Mutex;

use winapi::shared::basetsd::SIZE_T;
use winapi::shared::minwindef::{DWORD, FALSE, TRUE};
use winapi::um::handleapi::{DuplicateHandle, INVALID_HANDLE_VALUE, SetHandleInformation};
use winapi::um::jobapi2::{AssignProcessToJobObject, CreateJobObjectW, SetInformationJobObject};
use winapi::um::namedpipeapi::CreatePipe;
use winapi::um::processenv::GetStdHandle;
use winapi::um::processthreadsapi::{
    CreateProcessW, DeleteProcThreadAttributeList, GetCurrentProcess, GetExitCodeProcess,
    InitializeProcThreadAttributeList, PROCESS_INFORMATION, ResumeThread, TerminateProcess,
    UpdateProcThreadAttribute,
};
use winapi::um::synchapi::WaitForSingleObject;
use winapi::um::winbase::{
    CREATE_SUSPENDED, CREATE_UNICODE_ENVIRONMENT, EXTENDED_STARTUPINFO_PRESENT,
    HANDLE_FLAG_INHERIT, INFINITE, STARTF_USESHOWWINDOW, STARTF_USESTDHANDLES, STARTUPINFOEXW,
    STD_ERROR_HANDLE, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, WAIT_OBJECT_0,
};
use winapi::um::winnt::{
    DUPLICATE_SAME_ACCESS, HANDLE, JOB_OBJECT_LIMIT_BREAKAWAY_OK,
    JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JobObjectExtendedLimitInformation,
};

/// `ProcThreadAttributeHandleList | PROC_THREAD_ATTRIBUTE_INPUT`, which winapi lacks
const PROC_THREAD_ATTRIBUTE_HANDLE_LIST: usize = 0x0002_0002;
const SW_HIDE: u16 = 0;
const SW_SHOWDEFAULT: u16 = 10;

/// Handles turn inheritable only while this is held, so a child we start
/// does not inherit another's pipe and keep it open
static INHERITING: Mutex<()> = Mutex::new(());

/// What [`spawn`] starts
pub(super) struct Spawn<'a> {
    /// `lpApplicationName`, or the command line's first word looked up as
    /// `CreateProcessW` looks it up
    pub application: Option<&'a str>,
    pub command_line: String,
    pub cwd: &'a str,
    pub env: &'a HashMap<String, String>,
    /// Nx's own stdout and stderr in place of pipes
    pub inherit_output: bool,
    /// `windowsHide`
    pub hide: bool,
}

pub(super) struct Spawned {
    pub pid: u32,
    pub process: Process,
    pub stdout: Option<File>,
    pub stderr: Option<File>,
}

/// A child's process handle, which keeps its pid from reuse, and its job
pub(super) struct Process {
    handle: OwnedHandle,
    job: Option<OwnedHandle>,
    exited: bool,
}

impl Process {
    /// Its exit, and the handle that holds its pid until dropped
    pub async fn wait(self) -> (io::Result<ExitStatus>, Option<Process>) {
        let waited = tokio::task::spawn_blocking(move || {
            let mut process = self;
            let status = process.wait_blocking();
            (status, process)
        })
        .await;
        match waited {
            Ok((status, process)) => (status, Some(process)),
            Err(e) => (Err(io::Error::other(e)), None),
        }
    }

    fn wait_blocking(&mut self) -> io::Result<ExitStatus> {
        let handle = self.handle.as_raw_handle() as HANDLE;
        if unsafe { WaitForSingleObject(handle, INFINITE) } != WAIT_OBJECT_0 {
            return Err(io::Error::last_os_error());
        }
        let mut code: DWORD = 0;
        if unsafe { GetExitCodeProcess(handle, &mut code) } == FALSE {
            return Err(io::Error::last_os_error());
        }
        self.exited = true;
        // As libuv: the job only ever held this child
        self.job = None;
        Ok(ExitStatus::from_raw(code))
    }
}

impl Drop for Process {
    fn drop(&mut self) {
        // Closing a running child's job kills it: keep it until Nx exits, as libuv does
        if !self.exited {
            std::mem::forget(self.job.take());
        }
    }
}

pub(super) fn spawn(spawn: Spawn) -> io::Result<Spawned> {
    let mut command_line = wide(&spawn.command_line);
    let application = spawn.application.map(wide);
    let cwd = wide(spawn.cwd);
    let mut env = env_block(spawn.env)?;
    let stdin = duplicate_std(STD_INPUT_HANDLE)?;
    let (stdout, stdout_end) = output(spawn.inherit_output, STD_OUTPUT_HANDLE)?;
    let (stderr, stderr_end) = output(spawn.inherit_output, STD_ERROR_HANDLE)?;
    let mut inherited: Vec<HANDLE> = [&stdin, &stdout_end, &stderr_end]
        .into_iter()
        .flatten()
        .map(|h| h.as_raw_handle() as HANDLE)
        .collect();

    let mut attributes = AttributeList::new()?;
    if !inherited.is_empty() {
        let ok = unsafe {
            UpdateProcThreadAttribute(
                attributes.list(),
                0,
                PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
                inherited.as_mut_ptr().cast(),
                inherited.len() * size_of::<HANDLE>(),
                null_mut(),
                null_mut(),
            )
        };
        if ok == FALSE {
            return Err(io::Error::last_os_error());
        }
    }
    let raw = |h: &Option<OwnedHandle>| {
        h.as_ref()
            .map_or(null_mut(), |h| h.as_raw_handle() as HANDLE)
    };
    let mut startup: STARTUPINFOEXW = unsafe { zeroed() };
    startup.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as DWORD;
    startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES | STARTF_USESHOWWINDOW;
    startup.StartupInfo.wShowWindow = if spawn.hide { SW_HIDE } else { SW_SHOWDEFAULT };
    startup.StartupInfo.hStdInput = raw(&stdin);
    startup.StartupInfo.hStdOutput = raw(&stdout_end);
    startup.StartupInfo.hStdError = raw(&stderr_end);
    startup.lpAttributeList = attributes.list();

    let mut info: PROCESS_INFORMATION = unsafe { zeroed() };
    let created = {
        let _inheriting = INHERITING.lock().unwrap_or_else(|e| e.into_inner());
        for handle in &inherited {
            unsafe { SetHandleInformation(*handle, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT) };
        }
        let created = unsafe {
            CreateProcessW(
                application.as_ref().map_or(null(), |a| a.as_ptr()),
                command_line.as_mut_ptr(),
                null_mut(),
                null_mut(),
                if inherited.is_empty() { FALSE } else { TRUE },
                CREATE_UNICODE_ENVIRONMENT | EXTENDED_STARTUPINFO_PRESENT | CREATE_SUSPENDED,
                env.as_mut_ptr().cast(),
                cwd.as_ptr(),
                &mut startup.StartupInfo,
                &mut info,
            )
        };
        drop((stdin, stdout_end, stderr_end));
        created
    };
    if created == FALSE {
        return Err(io::Error::last_os_error());
    }
    let handle = unsafe { owned(info.hProcess) };
    let thread = unsafe { owned(info.hThread) };
    // As libuv: fails only for a child that already ended, which needs no job
    let job = job().filter(|job| unsafe {
        AssignProcessToJobObject(job.as_raw_handle() as HANDLE, info.hProcess) != FALSE
    });
    if unsafe { ResumeThread(thread.as_raw_handle() as HANDLE) } == DWORD::MAX {
        let e = io::Error::last_os_error();
        unsafe { TerminateProcess(info.hProcess, 1) };
        return Err(e);
    }
    Ok(Spawned {
        pid: info.dwProcessId,
        process: Process {
            handle,
            job,
            exited: false,
        },
        stdout: stdout.map(File::from),
        stderr: stderr.map(File::from),
    })
}

/// libuv's quoting of one argument, as std's `Command` also quotes it
pub(super) fn append_arg(line: &mut String, arg: &str, force_quotes: bool) {
    let quote = force_quotes || arg.is_empty() || arg.contains([' ', '\t']);
    if quote {
        line.push('"');
    }
    let mut backslashes = 0;
    for c in arg.chars() {
        if c == '\\' {
            backslashes += 1;
        } else {
            if c == '"' {
                line.extend(std::iter::repeat_n('\\', backslashes + 1));
            }
            backslashes = 0;
        }
        line.push(c);
    }
    if quote {
        line.extend(std::iter::repeat_n('\\', backslashes));
        line.push('"');
    }
}

fn wide(s: &str) -> Vec<u16> {
    OsStr::new(s).encode_wide().chain(Some(0)).collect()
}

unsafe fn owned(handle: HANDLE) -> OwnedHandle {
    unsafe { OwnedHandle::from_raw_handle(handle as RawHandle) }
}

/// Sorted without regard to case, as `CreateProcessW` wants it
fn env_block(env: &HashMap<String, String>) -> io::Result<Vec<u16>> {
    let mut entries: Vec<_> = env.iter().collect();
    entries.sort_by_cached_key(|(key, _)| key.to_uppercase().encode_utf16().collect::<Vec<_>>());
    let mut block = vec![];
    for (key, value) in entries {
        // `=C:` and its like start with `=`
        if key.is_empty() || key[1..].contains('=') || key.contains('\0') || value.contains('\0') {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                format!("the env variable {key:?} cannot be passed on"),
            ));
        }
        block.extend(key.encode_utf16());
        block.push(u16::from(b'='));
        block.extend(value.encode_utf16());
        block.push(0);
    }
    if block.is_empty() {
        block.push(0);
    }
    block.push(0);
    Ok(block)
}

/// Nx's own std handle, as a copy the child can inherit, or None without one
fn duplicate_std(which: DWORD) -> io::Result<Option<OwnedHandle>> {
    let handle = unsafe { GetStdHandle(which) };
    if handle.is_null() || handle == INVALID_HANDLE_VALUE {
        return Ok(None);
    }
    let mut copy: HANDLE = null_mut();
    let ok = unsafe {
        DuplicateHandle(
            GetCurrentProcess(),
            handle,
            GetCurrentProcess(),
            &mut copy,
            0,
            FALSE,
            DUPLICATE_SAME_ACCESS,
        )
    };
    if ok == FALSE {
        return Err(io::Error::last_os_error());
    }
    Ok(Some(unsafe { owned(copy) }))
}

/// Our end of a pipe and the child's, or Nx's own handle
fn output(inherit: bool, which: DWORD) -> io::Result<(Option<OwnedHandle>, Option<OwnedHandle>)> {
    if inherit {
        return Ok((None, duplicate_std(which)?));
    }
    let (mut read, mut write): (HANDLE, HANDLE) = (null_mut(), null_mut());
    if unsafe { CreatePipe(&mut read, &mut write, null_mut(), 0) } == FALSE {
        return Err(io::Error::last_os_error());
    }
    Ok(unsafe { (Some(owned(read)), Some(owned(write))) })
}

/// A job that kills its child when Nx exits, as libuv gives each child
fn job() -> Option<OwnedHandle> {
    let job = unsafe { CreateJobObjectW(null_mut(), null()) };
    if job.is_null() {
        return None;
    }
    let job = unsafe { owned(job) };
    let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { zeroed() };
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_BREAKAWAY_OK
        | JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK
        | JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION
        | JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    let ok = unsafe {
        SetInformationJobObject(
            job.as_raw_handle() as HANDLE,
            JobObjectExtendedLimitInformation,
            (&mut limits as *mut JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
            size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as DWORD,
        )
    };
    (ok != FALSE).then_some(job)
}

/// A one-attribute `PROC_THREAD_ATTRIBUTE_LIST`
struct AttributeList(Vec<u64>);

impl AttributeList {
    fn new() -> io::Result<Self> {
        let mut size: SIZE_T = 0;
        unsafe { InitializeProcThreadAttributeList(null_mut(), 1, 0, &mut size) };
        let mut list = AttributeList(vec![0; size.div_ceil(8)]);
        if unsafe { InitializeProcThreadAttributeList(list.list(), 1, 0, &mut size) } == FALSE {
            let e = io::Error::last_os_error();
            // Not initialized, so nothing to delete
            list.0 = Vec::new();
            return Err(e);
        }
        Ok(list)
    }

    fn list(&mut self) -> winapi::um::processthreadsapi::LPPROC_THREAD_ATTRIBUTE_LIST {
        self.0.as_mut_ptr().cast()
    }
}

impl Drop for AttributeList {
    fn drop(&mut self) {
        if !self.0.is_empty() {
            unsafe { DeleteProcThreadAttributeList(self.list()) };
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quotes_as_libuv_does() {
        let quoted = |arg, force| {
            let mut line = String::new();
            append_arg(&mut line, arg, force);
            line
        };
        assert_eq!(quoted("plain", false), "plain");
        assert_eq!(quoted("plain", true), "\"plain\"");
        assert_eq!(quoted("", false), "\"\"");
        assert_eq!(quoted("a b", false), "\"a b\"");
        assert_eq!(quoted("a\"b", false), "a\\\"b");
        assert_eq!(quoted("C:\\a b\\", false), "\"C:\\a b\\\\\"");
        assert_eq!(quoted("a\\\\\"b", false), "a\\\\\\\\\\\"b");
    }

    #[test]
    fn sorts_the_env_block_without_regard_to_case() {
        let env = HashMap::from([
            ("b".to_string(), "2".to_string()),
            ("A".to_string(), "1".to_string()),
            ("=C:".to_string(), "C:\\".to_string()),
        ]);
        let block = String::from_utf16(&env_block(&env).unwrap()).unwrap();
        assert_eq!(block, "=C:=C:\\\0A=1\0b=2\0\0");
        assert_eq!(env_block(&HashMap::new()).unwrap(), [0, 0]);
        let bad = HashMap::from([("A=B".to_string(), String::new())]);
        assert!(env_block(&bad).is_err());
    }
}
