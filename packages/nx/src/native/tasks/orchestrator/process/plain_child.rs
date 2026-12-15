//! Starts a plain child as libuv does: stdin inherited, output piped or Nx's
//! own, optionally in a session of its own and with an fd on 3. `spawn` is
//! `RunningNodeProcess`'s `/bin/sh -c`. It uses posix_spawn where libc
//! allows, since a fork copies the page tables of the whole Node process.

use std::collections::HashMap;
use std::ffi::{CStr, CString};
use std::io;
use std::os::fd::{AsRawFd, BorrowedFd, OwnedFd};
use std::os::raw::{c_char, c_int};
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::process::{ExitStatus, Stdio};
use std::sync::OnceLock;

use nix::libc;
use tokio::net::unix::pipe::Receiver;
use tokio::sync::oneshot;

pub(in crate::native::tasks::orchestrator) struct PlainChild {
    pub pid: u32,
    pub stdout: OwnedFd,
    pub stderr: OwnedFd,
}

/// A child's output pipe
pub(in crate::native::tasks::orchestrator) type Output = Receiver;

/// A child's exit, waited for off this thread: tokio's SIGCHLD reaper misses
/// exits once libuv takes over the signal
pub(in crate::native::tasks::orchestrator) struct Exit {
    pid: u32,
    exited: oneshot::Receiver<()>,
}

impl PlainChild {
    /// Its output, and its exit. `forget` runs if the exit is dropped before
    /// the child exits, before the reap frees its pid.
    pub fn watch(
        self,
        forget: impl FnOnce() + Send + 'static,
    ) -> (Option<Output>, Option<Output>, Exit) {
        let pid = self.pid;
        let (exited_tx, exited) = oneshot::channel();
        tokio::task::spawn_blocking(move || {
            let _ = wait_exit(pid);
            // Nothing waits for it any more
            if exited_tx.send(()).is_err() {
                // Before the reap, while the zombie still holds the pid
                forget();
                let _ = reap(pid);
            }
        });
        let stdout = Receiver::from_owned_fd(self.stdout).ok();
        let stderr = Receiver::from_owned_fd(self.stderr).ok();
        (stdout, stderr, Exit { pid, exited })
    }
}

impl Exit {
    /// Resolves once the child exits. Its pid stays taken until [`Exit::reap`].
    pub async fn exited(&mut self) {
        let _ = (&mut self.exited).await;
    }

    pub fn reap(&mut self) -> io::Result<ExitStatus> {
        reap(self.pid)
    }
}

/// The shell `spawn` runs
pub(in crate::native::tasks::orchestrator) fn shell() -> &'static str {
    "/bin/sh"
}

/// What a child runs and how it starts
pub(super) struct Launch<'a> {
    /// `argv[0]` is the program's path: posix_spawn searches no `PATH`
    pub argv: Vec<CString>,
    pub cwd: &'a str,
    pub env: &'a HashMap<String, String>,
    pub stdin: Option<BorrowedFd<'a>>,
    /// libuv's `detached`
    pub new_session: bool,
    /// Placed on fd 3, as Node's `ipc` stdio is
    pub fd3: Option<BorrowedFd<'a>>,
    /// Nx's own stdout and stderr in place of pipes, as Node's `inherit` gives
    pub inherit_output: bool,
}

/// fd 0, if it is open
pub(in crate::native::tasks::orchestrator) fn inherited_stdin() -> Option<BorrowedFd<'static>> {
    // SAFETY: fd 0 stays open for the process's life once it is open here
    (unsafe { libc::fcntl(0, libc::F_GETFD) } != -1).then(|| unsafe { BorrowedFd::borrow_raw(0) })
}

/// `/bin/sh -c command` in a session of its own
pub(in crate::native::tasks::orchestrator) fn spawn(
    command: &str,
    cwd: &str,
    env: &HashMap<String, String>,
    stdin: Option<BorrowedFd>,
) -> io::Result<PlainChild> {
    spawn_with(Launch {
        argv: vec![
            c"/bin/sh".to_owned(),
            c"-c".to_owned(),
            CString::new(command).map_err(io::Error::other)?,
        ],
        cwd,
        env,
        stdin,
        new_session: true,
        fd3: None,
        inherit_output: false,
    })
}

pub(super) fn spawn_with(launch: Launch) -> io::Result<PlainChild> {
    let (stdout, mut stdout_w) = io::pipe()?;
    let (stderr, mut stderr_w) = io::pipe()?;
    if launch.inherit_output {
        // Nothing writes the pipes, so they read as closed at once
        stdout_w = inherited(1)?;
        stderr_w = inherited(2)?;
    }
    // libuv's child makes it blocking, which the parent shares: the open file
    // is the same. A dup put onto fd 0 drops `uv_tty_init`'s close-on-exec.
    let stdin = launch.stdin.and_then(|fd| {
        clear_non_blocking(fd);
        fd.try_clone_to_owned().ok()
    });
    // Off fd 3, where a dup2 onto itself would keep close-on-exec
    let fd3 = launch.fd3.map(above_fd3).transpose()?;
    let pid = match posix_spawn(&launch, stdin.as_ref(), fd3.as_ref(), &stdout_w, &stderr_w) {
        Some(spawned) => spawned?,
        None => fork(&launch, stdin, fd3, stdout_w, stderr_w)?,
    };
    Ok(PlainChild {
        pid,
        stdout: stdout.into(),
        stderr: stderr.into(),
    })
}

/// A close-on-exec dup of `fd` numbered above 3
pub(super) fn above_fd3(fd: BorrowedFd) -> io::Result<OwnedFd> {
    use nix::fcntl::{FcntlArg, fcntl};
    let raw = fcntl(fd, FcntlArg::F_DUPFD_CLOEXEC(10)).map_err(io::Error::from)?;
    // SAFETY: fcntl just returned it, and nothing else owns it
    Ok(unsafe { <OwnedFd as std::os::fd::FromRawFd>::from_raw_fd(raw) })
}

/// A dup of Nx's own `fd`, made blocking as libuv's child makes its stdio
fn inherited(fd: c_int) -> io::Result<io::PipeWriter> {
    // SAFETY: only borrowed for the dup; fcntl fails on a closed fd
    let fd = unsafe { BorrowedFd::borrow_raw(fd) };
    clear_non_blocking(fd);
    above_fd3(fd).map(io::PipeWriter::from)
}

fn clear_non_blocking(fd: BorrowedFd) {
    use nix::fcntl::{FcntlArg, OFlag, fcntl};
    if let Ok(flags) = fcntl(fd, FcntlArg::F_GETFL) {
        let blocking = OFlag::from_bits_truncate(flags) - OFlag::O_NONBLOCK;
        let _ = fcntl(fd, FcntlArg::F_SETFL(blocking));
    }
}

/// Blocks until `pid` exits, leaving it to [`reap`]: its pid stays taken
/// until then
pub(super) fn wait_exit(pid: u32) -> io::Result<()> {
    loop {
        let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
        let flags = libc::WEXITED | libc::WNOWAIT;
        if unsafe { libc::waitid(libc::P_PID, pid as libc::id_t, &mut info, flags) } == 0 {
            return Ok(());
        }
        let err = io::Error::last_os_error();
        if err.kind() != io::ErrorKind::Interrupted {
            return Err(err);
        }
    }
}

pub(super) fn reap(pid: u32) -> io::Result<ExitStatus> {
    let mut status: c_int = 0;
    loop {
        if unsafe { libc::waitpid(pid as libc::pid_t, &mut status, 0) } != -1 {
            return Ok(ExitStatus::from_raw(status));
        }
        let err = io::Error::last_os_error();
        if err.kind() != io::ErrorKind::Interrupted {
            return Err(err);
        }
    }
}

/// `std::process::Command` forks once it has a `pre_exec`
fn fork(
    launch: &Launch,
    stdin: Option<OwnedFd>,
    fd3: Option<OwnedFd>,
    stdout: io::PipeWriter,
    stderr: io::PipeWriter,
) -> io::Result<u32> {
    use std::ffi::OsStr;
    use std::os::unix::ffi::OsStrExt;
    let [program, args @ ..] = launch.argv.as_slice() else {
        return Err(io::Error::other("no program to run"));
    };
    let mut command = std::process::Command::new(OsStr::from_bytes(program.as_bytes()));
    command
        .args(args.iter().map(|a| OsStr::from_bytes(a.as_bytes())))
        .current_dir(launch.cwd)
        .env_clear()
        .envs(launch.env)
        .stdin(stdin.map_or_else(Stdio::inherit, Stdio::from))
        .stdout(stdout)
        .stderr(stderr);
    let new_session = launch.new_session;
    let fd3 = fd3.as_ref().map(|fd| fd.as_raw_fd());
    unsafe {
        // std resets SIGPIPE but leaves the signal mask as it was
        command.pre_exec(move || {
            let mut empty: libc::sigset_t = std::mem::zeroed();
            libc::sigemptyset(&mut empty);
            libc::sigprocmask(libc::SIG_SETMASK, &empty, std::ptr::null_mut());
            if new_session {
                nix::unistd::setsid().map_err(io::Error::from)?;
            }
            if let Some(fd) = fd3
                && libc::dup2(fd, 3) == -1
            {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        });
    }
    // Dropping a std Child neither waits nor kills
    Ok(command.spawn()?.id())
}

type FileActionPath =
    unsafe extern "C" fn(*mut libc::posix_spawn_file_actions_t, *const c_char) -> c_int;

fn lookup(name: &CStr) -> Option<usize> {
    let p = unsafe { libc::dlsym(libc::RTLD_DEFAULT, name.as_ptr()) };
    (!p.is_null()).then_some(p as usize)
}

/// Looked up at runtime: the published binary links an older glibc
fn addchdir() -> Option<FileActionPath> {
    static F: OnceLock<Option<usize>> = OnceLock::new();
    let f = *F.get_or_init(|| {
        lookup(c"posix_spawn_file_actions_addchdir")
            .or_else(|| lookup(c"posix_spawn_file_actions_addchdir_np"))
    });
    f.map(|p| unsafe { std::mem::transmute::<usize, FileActionPath>(p) })
}

#[cfg(target_os = "linux")]
const POSIX_SPAWN_SETSID: c_int = libc::POSIX_SPAWN_SETSID as c_int;
/// `sys/spawn.h`; the libc crate has no Apple value
#[cfg(target_vendor = "apple")]
const POSIX_SPAWN_SETSID: c_int = 0x0400;

#[cfg(not(any(target_os = "linux", target_vendor = "apple")))]
fn posix_spawn(
    _: &Launch,
    _: Option<&OwnedFd>,
    _: Option<&OwnedFd>,
    _: &io::PipeWriter,
    _: &io::PipeWriter,
) -> Option<io::Result<u32>> {
    None
}

/// `None` when libc can't set the child up this way; [`fork`] then does
#[cfg(any(target_os = "linux", target_vendor = "apple"))]
fn posix_spawn(
    launch: &Launch,
    stdin: Option<&OwnedFd>,
    fd3: Option<&OwnedFd>,
    stdout: &io::PipeWriter,
    stderr: &io::PipeWriter,
) -> Option<io::Result<u32>> {
    let addchdir = addchdir()?;
    let program = launch.argv.first()?;
    let env = launch
        .env
        .iter()
        .map(|(key, value)| CString::new(format!("{key}={value}")).ok())
        .collect::<Option<Vec<_>>>()?;
    let cwd = CString::new(launch.cwd).ok()?;
    let mut argv: Vec<*mut c_char> = launch.argv.iter().map(|a| a.as_ptr() as *mut _).collect();
    argv.push(std::ptr::null_mut());
    let mut envp: Vec<*mut c_char> = env.iter().map(|e| e.as_ptr() as *mut _).collect();
    envp.push(std::ptr::null_mut());

    unsafe {
        let mut attr: libc::posix_spawnattr_t = std::mem::zeroed();
        let mut actions: libc::posix_spawn_file_actions_t = std::mem::zeroed();
        if libc::posix_spawnattr_init(&mut attr) != 0 {
            return None;
        }
        if libc::posix_spawn_file_actions_init(&mut actions) != 0 {
            libc::posix_spawnattr_destroy(&mut attr);
            return None;
        }
        let result = (|| {
            // libuv's child resets signals 1-31 and unblocks them all
            let mut defaults: libc::sigset_t = std::mem::zeroed();
            libc::sigemptyset(&mut defaults);
            for signo in 1..32 {
                if signo != libc::SIGKILL && signo != libc::SIGSTOP {
                    libc::sigaddset(&mut defaults, signo);
                }
            }
            let mut mask: libc::sigset_t = std::mem::zeroed();
            libc::sigemptyset(&mut mask);
            let mut flags =
                libc::POSIX_SPAWN_SETSIGDEF as c_int | libc::POSIX_SPAWN_SETSIGMASK as c_int;
            if launch.new_session {
                flags |= POSIX_SPAWN_SETSID;
            }
            // As libuv's posix_spawn on macOS: only the fds set up here survive
            #[cfg(target_vendor = "apple")]
            {
                flags |= libc::POSIX_SPAWN_CLOEXEC_DEFAULT as c_int;
            }
            let dup2 = |actions: &mut libc::posix_spawn_file_actions_t, fd: c_int, to: c_int| {
                libc::posix_spawn_file_actions_adddup2(actions, fd, to) != 0
            };
            if libc::posix_spawnattr_setflags(&mut attr, flags as _) != 0
                || libc::posix_spawnattr_setsigdefault(&mut attr, &defaults) != 0
                || libc::posix_spawnattr_setsigmask(&mut attr, &mask) != 0
                || stdin.is_some_and(|fd| dup2(&mut actions, fd.as_raw_fd(), 0))
                || dup2(&mut actions, stdout.as_raw_fd(), 1)
                || dup2(&mut actions, stderr.as_raw_fd(), 2)
                || fd3.is_some_and(|fd| dup2(&mut actions, fd.as_raw_fd(), 3))
                || addchdir(&mut actions, cwd.as_ptr()) != 0
            {
                return None;
            }
            let mut pid: libc::pid_t = 0;
            match libc::posix_spawn(
                &mut pid,
                program.as_ptr(),
                &actions,
                &attr,
                argv.as_ptr(),
                envp.as_ptr(),
            ) {
                0 => Some(Ok(pid as u32)),
                // A libc without POSIX_SPAWN_SETSID
                libc::EINVAL => None,
                e => Some(Err(io::Error::from_raw_os_error(e))),
            }
        })();
        libc::posix_spawn_file_actions_destroy(&mut actions);
        libc::posix_spawnattr_destroy(&mut attr);
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;
    use std::os::fd::AsFd;
    use std::time::{Duration, Instant};

    fn env() -> HashMap<String, String> {
        HashMap::from([("PATH".into(), std::env::var("PATH").unwrap_or_default())])
    }

    fn shell<'a>(command: &str, env: &'a HashMap<String, String>) -> Launch<'a> {
        Launch {
            argv: vec![
                c"/bin/sh".to_owned(),
                c"-c".to_owned(),
                CString::new(command).unwrap(),
            ],
            cwd: "/",
            env,
            stdin: None,
            new_session: true,
            fd3: None,
            inherit_output: false,
        }
    }

    fn sh(command: &str) -> Vec<CString> {
        vec![
            c"/bin/sh".to_owned(),
            c"-c".to_owned(),
            CString::new(command).unwrap(),
        ]
    }

    fn finish(child: PlainChild) -> (String, ExitStatus) {
        wait_exit(child.pid).unwrap();
        let status = reap(child.pid).unwrap();
        let mut out = String::new();
        std::fs::File::from(child.stdout)
            .read_to_string(&mut out)
            .unwrap();
        (out, status)
    }

    /// As `uv_tty_init` leaves a terminal stdin
    fn close_on_exec_non_blocking_pipe() -> (io::PipeReader, io::PipeWriter) {
        let (reader, writer) = io::pipe().unwrap();
        let fd = reader.as_raw_fd();
        unsafe {
            let flags = libc::fcntl(fd, libc::F_GETFL);
            assert_ne!(libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK), -1);
        }
        (reader, writer)
    }

    const READS_BLOCKING_STDIN: &str = "python3 -c 'import fcntl, os; exit(1 if fcntl.fcntl(0, fcntl.F_GETFL) & os.O_NONBLOCK else 0)'";

    #[test]
    fn a_child_leads_a_session_of_its_own() {
        let child = spawn("sleep 5", "/", &env(), None).unwrap();
        let pid = nix::unistd::Pid::from_raw(child.pid as i32);
        let session = nix::unistd::getsid(Some(pid));
        nix::sys::signal::kill(pid, nix::sys::signal::Signal::SIGKILL).unwrap();
        finish(child);
        assert_eq!(session, Ok(pid));
    }

    #[test]
    fn a_child_runs_in_its_cwd_with_its_env() {
        let cwd = dunce::canonicalize(std::env::temp_dir()).unwrap();
        let env = HashMap::from([("NX_PLAIN".into(), "42".into())]);
        let child = spawn(
            r#"pwd; echo "$NX_PLAIN" >&2; exit 3"#,
            cwd.to_str().unwrap(),
            &env,
            None,
        )
        .unwrap();
        let stderr = child.stderr.try_clone().unwrap();
        let (out, status) = finish(child);
        let mut err = String::new();
        std::fs::File::from(stderr)
            .read_to_string(&mut err)
            .unwrap();
        assert_eq!(status.code(), Some(3), "{out}");
        assert_eq!(out, format!("{}\n", cwd.display()));
        assert_eq!(err, "42\n");
    }

    #[test]
    fn a_child_reads_a_close_on_exec_non_blocking_stdin_as_blocking() {
        let (reader, _writer) = close_on_exec_non_blocking_pipe();
        let child = spawn(READS_BLOCKING_STDIN, "/", &env(), Some(reader.as_fd())).unwrap();
        assert!(finish(child).1.success());
    }

    #[test]
    fn a_forked_child_reads_a_close_on_exec_non_blocking_stdin_as_blocking() {
        let (reader, _writer) = close_on_exec_non_blocking_pipe();
        clear_non_blocking(reader.as_fd());
        let (_, stdout_w) = io::pipe().unwrap();
        let (_, stderr_w) = io::pipe().unwrap();
        let stdin = reader.as_fd().try_clone_to_owned().unwrap();
        let env = env();
        let pid = fork(
            &shell(READS_BLOCKING_STDIN, &env),
            Some(stdin),
            None,
            stdout_w,
            stderr_w,
        )
        .unwrap();
        wait_exit(pid).unwrap();
        assert!(reap(pid).unwrap().success());
    }

    #[test]
    fn the_exit_is_seen_while_a_descendant_holds_the_pipes() {
        let child = spawn("(sleep 3) & exit 0", "/", &env(), None).unwrap();
        let start = Instant::now();
        wait_exit(child.pid).unwrap();
        assert!(reap(child.pid).unwrap().success());
        assert!(
            start.elapsed() < Duration::from_secs(2),
            "{:?}",
            start.elapsed()
        );
    }

    #[test]
    fn the_pid_stays_taken_until_it_is_reaped() {
        let child = spawn("exit 0", "/", &env(), None).unwrap();
        wait_exit(child.pid).unwrap();
        // A zombie: still signalable, so a kill now can't reach a reused pid
        assert_eq!(unsafe { libc::kill(child.pid as libc::pid_t, 0) }, 0);
        reap(child.pid).unwrap();
    }

    #[cfg(any(target_os = "linux", target_vendor = "apple"))]
    #[test]
    fn posix_spawns_where_libc_allows() {
        if cfg!(target_os = "linux") && addchdir().is_none() {
            return;
        }
        let (_, stdout) = io::pipe().unwrap();
        let (_, stderr) = io::pipe().unwrap();
        let env = env();
        let pid = posix_spawn(&shell("exit 0", &env), None, None, &stdout, &stderr)
            .expect("no fork")
            .unwrap();
        wait_exit(pid).unwrap();
        assert!(reap(pid).unwrap().success());
    }

    #[test]
    fn reports_a_signal_exit() {
        let child = spawn("kill -TERM $$", "/", &env(), None).unwrap();
        assert_eq!(finish(child).1.signal(), Some(libc::SIGTERM));
    }

    #[test]
    fn dies_of_sigpipe_although_the_parent_ignores_it() {
        let child = spawn("kill -PIPE $$", "/", &env(), None).unwrap();
        assert_eq!(finish(child).1.signal(), Some(libc::SIGPIPE));
    }

    #[test]
    fn a_child_put_in_no_session_of_its_own_shares_this_one() {
        let env = env();
        let child = spawn_with(Launch {
            argv: sh("sleep 5"),
            new_session: false,
            ..shell("", &env)
        })
        .unwrap();
        let pid = nix::unistd::Pid::from_raw(child.pid as i32);
        let session = nix::unistd::getsid(Some(pid));
        nix::sys::signal::kill(pid, nix::sys::signal::Signal::SIGKILL).unwrap();
        finish(child);
        assert_eq!(session, nix::unistd::getsid(None));
    }

    #[test]
    fn a_child_given_nx_output_writes_no_pipe() {
        let env = env();
        let child = spawn_with(Launch {
            argv: sh("exec 4>&1 5>&2 && sleep 0.5"),
            inherit_output: true,
            ..shell("", &env)
        })
        .unwrap();
        let started = std::time::Instant::now();
        let mut out = String::new();
        std::fs::File::from(child.stdout)
            .read_to_string(&mut out)
            .unwrap();
        assert!(out.is_empty() && started.elapsed() < std::time::Duration::from_millis(400));
        wait_exit(child.pid).unwrap();
        assert!(reap(child.pid).unwrap().success());
    }

    #[test]
    fn a_child_given_nx_output_writes_nx_own_fds() {
        if std::env::var_os("PLAIN_CHILD_INHERIT_TEST").is_some() {
            unsafe {
                let flags = libc::fcntl(1, libc::F_GETFL);
                assert_ne!(libc::fcntl(1, libc::F_SETFL, flags | libc::O_NONBLOCK), -1);
            }
            let env = env();
            let child = spawn_with(Launch {
                argv: sh("echo to-nx-stdout; echo to-nx-stderr >&2"),
                inherit_output: true,
                ..shell("", &env)
            })
            .unwrap();
            wait_exit(child.pid).unwrap();
            assert!(reap(child.pid).unwrap().success());
            let flags = unsafe { libc::fcntl(1, libc::F_GETFL) };
            assert_eq!(flags & libc::O_NONBLOCK, 0, "fd 1 is still non-blocking");
            return;
        }
        // Run again in a child of its own, whose fd 1 and 2 are pipes read here
        let name = format!(
            "{}::a_child_given_nx_output_writes_nx_own_fds",
            module_path!().split_once("::").unwrap().1
        );
        let out = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", &name, "--nocapture"])
            .env("PLAIN_CHILD_INHERIT_TEST", "1")
            .output()
            .unwrap();
        let stdout = String::from_utf8_lossy(&out.stdout);
        let stderr = String::from_utf8_lossy(&out.stderr);
        assert!(out.status.success(), "{stdout}\n{stderr}");
        assert!(stdout.contains("to-nx-stdout\n"), "{stdout}");
        assert!(stderr.contains("to-nx-stderr\n"), "{stderr}");
        assert!(stdout.contains("1 passed"), "{stdout}");
    }

    /// Node's IPC stdio: the child reads and writes fd 3
    fn round_trip(fork_it: bool) -> String {
        let (parent, child_end) = std::os::unix::net::UnixStream::pair().unwrap();
        let env = env();
        let launch = Launch {
            argv: sh("read line <&3; echo \"got $line\" >&3"),
            fd3: Some(child_end.as_fd()),
            ..shell("", &env)
        };
        let pid = if fork_it {
            let (_, stdout) = io::pipe().unwrap();
            let (_, stderr) = io::pipe().unwrap();
            let fd3 = Some(above_fd3(child_end.as_fd()).unwrap());
            fork(&launch, None, fd3, stdout, stderr).unwrap()
        } else {
            spawn_with(launch).unwrap().pid
        };
        drop(child_end);
        let mut parent = parent;
        use std::io::Write;
        parent.write_all(b"ping\n").unwrap();
        let mut reply = String::new();
        parent.read_to_string(&mut reply).unwrap();
        wait_exit(pid).unwrap();
        assert!(reap(pid).unwrap().success());
        reply
    }

    #[test]
    fn a_child_reads_and_writes_the_fd_put_on_3() {
        assert_eq!(round_trip(false), "got ping\n");
    }

    #[test]
    fn a_forked_child_reads_and_writes_the_fd_put_on_3() {
        assert_eq!(round_trip(true), "got ping\n");
    }

    #[test]
    fn a_forked_child_dies_of_a_signal_the_parent_blocks() {
        use std::os::unix::process::ExitStatusExt;
        let env = env();
        let launch = Launch {
            argv: sh("kill -TERM $$"),
            ..shell("", &env)
        };
        let (_, stdout) = io::pipe().unwrap();
        let (_, stderr) = io::pipe().unwrap();
        let mut term: libc::sigset_t = unsafe { std::mem::zeroed() };
        let mut was: libc::sigset_t = unsafe { std::mem::zeroed() };
        unsafe {
            libc::sigemptyset(&mut term);
            libc::sigaddset(&mut term, libc::SIGTERM);
            libc::pthread_sigmask(libc::SIG_BLOCK, &term, &mut was);
        }
        let pid = fork(&launch, None, None, stdout, stderr);
        unsafe { libc::pthread_sigmask(libc::SIG_SETMASK, &was, std::ptr::null_mut()) };
        let pid = pid.unwrap();
        wait_exit(pid).unwrap();
        assert_eq!(reap(pid).unwrap().signal(), Some(libc::SIGTERM));
    }
}
