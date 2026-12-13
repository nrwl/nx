//! Starts a pty command as portable_pty's `spawn_command` does, optionally
//! with an fd on 3, which portable_pty closes. On Linux it uses posix_spawn:
//! a fork copies the parent's page tables, which costs tens of milliseconds
//! in a large Node process. macOS's posix_spawn leaves the child without a
//! controlling terminal, so there it forks.

use std::collections::BTreeSet;
use std::ffi::{CString, OsStr, OsString};
use std::io;
use std::os::fd::{AsRawFd, BorrowedFd, FromRawFd, OwnedFd};
#[cfg(target_os = "linux")]
use std::os::raw::c_char;
use std::os::raw::c_int;
use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};
#[cfg(target_os = "linux")]
use std::sync::OnceLock;

use nix::libc;
use portable_pty::CommandBuilder;

#[cfg(target_os = "linux")]
type FileActionPath =
    unsafe extern "C" fn(*mut libc::posix_spawn_file_actions_t, *const c_char) -> c_int;
#[cfg(target_os = "linux")]
type FileActionFd = unsafe extern "C" fn(*mut libc::posix_spawn_file_actions_t, c_int) -> c_int;

/// Looked up at runtime: the published binary links an older glibc
#[cfg(target_os = "linux")]
fn addchdir() -> Option<FileActionPath> {
    static F: OnceLock<Option<usize>> = OnceLock::new();
    let f = *F.get_or_init(|| lookup(c"posix_spawn_file_actions_addchdir_np"));
    f.map(|p| unsafe { std::mem::transmute::<usize, FileActionPath>(p) })
}

#[cfg(target_os = "linux")]
fn addclosefrom() -> Option<FileActionFd> {
    static F: OnceLock<Option<usize>> = OnceLock::new();
    let f = *F.get_or_init(|| lookup(c"posix_spawn_file_actions_addclosefrom_np"));
    f.map(|p| unsafe { std::mem::transmute::<usize, FileActionFd>(p) })
}

#[cfg(target_os = "linux")]
fn lookup(name: &std::ffi::CStr) -> Option<usize> {
    let p = unsafe { libc::dlsym(libc::RTLD_DEFAULT, name.as_ptr()) };
    (!p.is_null()).then_some(p as usize)
}

fn cstring(bytes: &[u8]) -> Option<CString> {
    CString::new(bytes).ok()
}

fn executable(path: &Path) -> bool {
    let Some(c) = cstring(path.as_os_str().as_bytes()) else {
        return false;
    };
    !path.is_dir() && unsafe { libc::access(c.as_ptr(), libc::X_OK) } == 0
}

/// portable_pty's `search_path`, without its error messages
fn resolve(exe: &OsStr, cwd: &Path, path_var: Option<&OsStr>) -> Option<PathBuf> {
    let exe_path = Path::new(exe);
    if exe_path.is_absolute() {
        return executable(exe_path).then(|| exe_path.to_path_buf());
    }
    if exe_path.components().count() > 1 || exe_path.starts_with(".") {
        let p = cwd.join(exe_path);
        return executable(&p).then_some(p);
    }
    std::env::split_paths(path_var?)
        .map(|dir| cwd.join(dir).join(exe))
        .find(|p| executable(p))
}

fn env_pairs(cmd: &CommandBuilder) -> Vec<(OsString, OsString)> {
    let mut keys: BTreeSet<OsString> = std::env::vars_os().map(|(k, _)| k).collect();
    keys.insert("SHELL".into());
    keys.extend(cmd.iter_extra_env_as_str().map(|(k, _)| OsString::from(k)));
    keys.into_iter()
        .filter_map(|key| {
            let value = match cmd.get_env(&key) {
                Some(value) => value.to_owned(),
                // portable_pty's default when the env has none
                None if key == "SHELL" => OsString::from(cmd.get_shell()),
                None => return None,
            };
            Some((key, value))
        })
        .collect()
}

#[cfg(target_os = "linux")]
fn env_of(cmd: &CommandBuilder) -> Option<Vec<CString>> {
    env_pairs(cmd)
        .into_iter()
        .map(|(key, value)| {
            let mut entry = key.as_bytes().to_vec();
            entry.push(b'=');
            entry.extend_from_slice(value.as_bytes());
            cstring(&entry)
        })
        .collect()
}

/// A close-on-exec dup of `fd` numbered above 3, so a dup2 onto 3 can't
/// land on itself and keep close-on-exec
fn above_fd3(fd: BorrowedFd) -> io::Result<OwnedFd> {
    let raw = unsafe { libc::fcntl(fd.as_raw_fd(), libc::F_DUPFD_CLOEXEC, 10) };
    if raw == -1 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: fcntl just returned it, and nothing else owns it
    Ok(unsafe { OwnedFd::from_raw_fd(raw) })
}

#[cfg(not(target_os = "linux"))]
pub fn spawn(_: &CommandBuilder, _: &Path, _: Option<BorrowedFd>) -> Option<io::Result<u32>> {
    None
}

/// `None` when posix_spawn cannot set the child up as portable_pty would;
/// the caller then forks. `fd3` is placed on the child's fd 3.
#[cfg(target_os = "linux")]
pub fn spawn(cmd: &CommandBuilder, tty: &Path, fd3: Option<BorrowedFd>) -> Option<io::Result<u32>> {
    let addchdir = addchdir()?;
    // portable_pty's fork closes every fd from 3 up
    let addclosefrom = addclosefrom()?;
    let fd3 = match fd3.map(above_fd3).transpose() {
        Ok(fd3) => fd3,
        Err(e) => return Some(Err(e)),
    };
    let argv0 = cmd.get_argv().first()?;
    let cwd = Path::new(cmd.get_cwd()?);
    if !cwd.is_dir() {
        return None;
    }
    let program = cstring(
        resolve(argv0, cwd, cmd.get_env("PATH"))?
            .as_os_str()
            .as_bytes(),
    )?;
    let args = cmd
        .get_argv()
        .iter()
        .map(|a| cstring(a.as_bytes()))
        .collect::<Option<Vec<_>>>()?;
    let env = env_of(cmd)?;
    let cwd = cstring(cwd.as_os_str().as_bytes())?;
    let tty = cstring(tty.as_os_str().as_bytes())?;

    let mut argv: Vec<*mut c_char> = args.iter().map(|a| a.as_ptr() as *mut _).collect();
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
            let mut defaults: libc::sigset_t = std::mem::zeroed();
            libc::sigemptyset(&mut defaults);
            for signo in [
                libc::SIGCHLD,
                libc::SIGHUP,
                libc::SIGINT,
                libc::SIGQUIT,
                libc::SIGTERM,
                libc::SIGALRM,
                // Node ignores it; std's Command resets it for every child too
                libc::SIGPIPE,
            ] {
                libc::sigaddset(&mut defaults, signo);
            }
            let mut mask: libc::sigset_t = std::mem::zeroed();
            libc::sigemptyset(&mut mask);
            let flags = libc::POSIX_SPAWN_SETSID as c_int
                | libc::POSIX_SPAWN_SETSIGDEF
                | libc::POSIX_SPAWN_SETSIGMASK;
            let close_from = if fd3.is_some() { 4 } else { 3 };
            if libc::posix_spawnattr_setflags(&mut attr, flags as _) != 0
                || libc::posix_spawnattr_setsigdefault(&mut attr, &defaults) != 0
                || libc::posix_spawnattr_setsigmask(&mut attr, &mask) != 0
                // Opened after setsid without O_NOCTTY, the tty becomes the
                // controlling terminal, as portable_pty's TIOCSCTTY makes it
                || libc::posix_spawn_file_actions_addopen(&mut actions, 0, tty.as_ptr(), libc::O_RDWR, 0)
                    != 0
                || libc::posix_spawn_file_actions_adddup2(&mut actions, 0, 1) != 0
                || libc::posix_spawn_file_actions_adddup2(&mut actions, 0, 2) != 0
                || addchdir(&mut actions, cwd.as_ptr()) != 0
                || fd3.as_ref().is_some_and(|fd| {
                    libc::posix_spawn_file_actions_adddup2(&mut actions, fd.as_raw_fd(), 3) != 0
                })
                || addclosefrom(&mut actions, close_from) != 0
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

/// [`spawn`]'s child, forked where posix_spawn can't start it: in a session
/// of its own on its controlling `tty`, with `fd3` on its fd 3
pub fn fork(cmd: &CommandBuilder, tty: &Path, fd3: Option<BorrowedFd>) -> io::Result<u32> {
    use std::os::unix::fs::OpenOptionsExt;
    use std::os::unix::process::CommandExt;
    let not_found = || io::Error::new(io::ErrorKind::NotFound, "no program to run");
    let argv0 = cmd.get_argv().first().ok_or_else(not_found)?;
    let cwd = Path::new(cmd.get_cwd().ok_or_else(not_found)?);
    let program = resolve(argv0, cwd, cmd.get_env("PATH")).ok_or_else(|| {
        io::Error::new(
            io::ErrorKind::NotFound,
            format!("{} not found", argv0.display()),
        )
    })?;
    let stdio = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .custom_flags(libc::O_NOCTTY)
        .open(tty)?;
    let fd3 = fd3.map(above_fd3).transpose()?;
    let src = fd3.as_ref().map(|fd| fd.as_raw_fd());
    let inherited = inheritable_fds(if fd3.is_some() { 4 } else { 3 });
    let mut command = std::process::Command::new(program);
    command
        .arg0(argv0)
        .args(&cmd.get_argv()[1..])
        .current_dir(cwd)
        .env_clear()
        .envs(env_pairs(cmd))
        .stdin(stdio.try_clone()?)
        .stdout(stdio.try_clone()?)
        .stderr(stdio);
    unsafe {
        // std has reset SIGPIPE by now, but leaves the signal mask as it was
        command.pre_exec(move || {
            let mut empty: libc::sigset_t = std::mem::zeroed();
            libc::sigemptyset(&mut empty);
            libc::sigprocmask(libc::SIG_SETMASK, &empty, std::ptr::null_mut());
            for signo in [
                libc::SIGCHLD,
                libc::SIGHUP,
                libc::SIGINT,
                libc::SIGQUIT,
                libc::SIGTERM,
                libc::SIGALRM,
            ] {
                libc::signal(signo, libc::SIG_DFL);
            }
            if libc::setsid() == -1
                || libc::ioctl(0, libc::TIOCSCTTY as _, 0) == -1
                || src.is_some_and(|src| libc::dup2(src, 3) == -1)
            {
                return Err(io::Error::last_os_error());
            }
            for &fd in &inherited {
                libc::close(fd);
            }
            Ok(())
        });
    }
    // Dropping a std Child neither waits nor kills
    let pid = command.spawn()?.id();
    drop(fd3);
    Ok(pid)
}

/// Inheritable fds from `from` up, which portable_pty's fork would close;
/// listed before the fork, as reading a directory after it isn't
/// async-signal-safe
fn inheritable_fds(from: c_int) -> Vec<c_int> {
    let Ok(dir) = std::fs::read_dir("/dev/fd") else {
        return Vec::new();
    };
    dir.filter_map(|entry| entry.ok()?.file_name().to_str()?.parse().ok())
        .filter(|&fd| fd >= from && unsafe { libc::fcntl(fd, libc::F_GETFD) } == 0)
        .collect()
}

/// Waits for a child started by [`spawn`] or [`fork`]
pub fn wait(pid: u32) -> io::Result<std::process::ExitStatus> {
    use std::os::unix::process::ExitStatusExt;
    let mut status: c_int = 0;
    loop {
        if unsafe { libc::waitpid(pid as libc::pid_t, &mut status, 0) } != -1 {
            return Ok(std::process::ExitStatus::from_raw(status));
        }
        let err = io::Error::last_os_error();
        if err.kind() != io::ErrorKind::Interrupted {
            return Err(err);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use portable_pty::{NativePtySystem, PtySize, PtySystem};
    use std::io::Read;
    use std::os::fd::AsFd;

    type Start<'a> = Box<dyn FnOnce(&CommandBuilder, &Path) -> Option<io::Result<u32>> + 'a>;

    /// Each way a child starts; posix_spawn gives `None` where it can't
    fn ways(fd3: Option<BorrowedFd>) -> Vec<(&'static str, Start)> {
        vec![
            ("spawned", Box::new(move |cmd, tty| spawn(cmd, tty, fd3))),
            (
                "forked",
                Box::new(move |cmd, tty| Some(fork(cmd, tty, fd3))),
            ),
        ]
    }

    fn sh(script: &str, cwd: &str) -> CommandBuilder {
        let mut cmd = CommandBuilder::new("sh");
        cmd.arg("-c");
        cmd.arg(script);
        cmd.cwd(cwd);
        cmd.env("NX_SPAWN_TEST", "42");
        cmd
    }

    /// Its output and exit status, or `None` if `start` can't start it
    fn run(cmd: &CommandBuilder, start: Start) -> Option<(String, std::process::ExitStatus)> {
        let _real_pty = super::super::pseudo_terminal::lock_real_pty();
        let pair = NativePtySystem::default()
            .openpty(PtySize::default())
            .unwrap();
        let tty = pair.master.tty_name().unwrap();
        let pid = start(cmd, &tty)?.unwrap();
        let mut reader = pair.master.try_clone_reader().unwrap();
        drop(pair.slave);
        let mut out = String::new();
        let mut buf = [0u8; 4096];
        // Read first: macOS holds the child's exit until its output is read.
        // EOF or EIO once the child's side closes.
        while let Ok(n) = reader.read(&mut buf) {
            if n == 0 {
                break;
            }
            out.push_str(&String::from_utf8_lossy(&buf[..n]));
        }
        let status = wait(pid).unwrap();
        Some((out.replace('\r', ""), status))
    }

    #[test]
    fn leads_a_session_whose_controlling_terminal_is_the_tty() {
        for (way, start) in ways(None) {
            let _real_pty = super::super::pseudo_terminal::lock_real_pty();
            let pair = NativePtySystem::default()
                .openpty(PtySize::default())
                .unwrap();
            let tty = pair.master.tty_name().unwrap();
            // Not a shell, which can take a controlling terminal itself
            let mut cmd = CommandBuilder::from_argv(vec!["/bin/sleep".into(), "1".into()]);
            cmd.cwd("/");
            let Some(pid) = start(&cmd, &tty) else {
                continue;
            };
            let pid = pid.unwrap() as libc::pid_t;
            let master = pair.master.as_raw_fd().unwrap();
            let (session, foreground) =
                unsafe { (libc::tcgetsid(master), libc::tcgetpgrp(master)) };
            wait(pid as u32).unwrap();
            assert_eq!((session, foreground), (pid, pid), "{way}");
        }
    }

    #[test]
    fn runs_in_its_cwd_with_its_env_and_exit_code() {
        let cmd = sh(r#"echo "cwd=$(pwd -P) env=$NX_SPAWN_TEST"; exit 3"#, "/tmp");
        let cwd = format!(
            "cwd={} env=42",
            dunce::canonicalize("/tmp").unwrap().display()
        );
        for (way, start) in ways(None) {
            let Some((out, status)) = run(&cmd, start) else {
                continue;
            };
            assert_eq!(status.code(), Some(3), "{way} {out}");
            assert!(out.lines().any(|l| l == cwd), "{way} {out:?}");
        }
    }

    #[test]
    fn reports_a_signal_exit() {
        use std::os::unix::process::ExitStatusExt;
        for (way, start) in ways(None) {
            let Some((_, status)) = run(&sh("kill -TERM $$", "/"), start) else {
                continue;
            };
            assert_eq!(status.signal(), Some(libc::SIGTERM), "{way}");
        }
    }

    #[test]
    fn dies_of_sigpipe_although_the_parent_ignores_it() {
        use std::os::unix::process::ExitStatusExt;
        for (way, start) in ways(None) {
            let Some((_, status)) = run(&sh("kill -PIPE $$", "/"), start) else {
                continue;
            };
            assert_eq!(status.signal(), Some(libc::SIGPIPE), "{way}");
        }
    }

    #[test]
    fn sets_shell_as_portable_pty_does_when_the_env_has_none() {
        let mut cmd = sh(r#"echo "shell=$SHELL""#, "/");
        cmd.env_remove("SHELL");
        let expected = format!("shell={}", cmd.get_shell());
        for (way, start) in ways(None) {
            let Some((out, _)) = run(&cmd, start) else {
                continue;
            };
            assert!(out.lines().any(|l| l == expected), "{way} {out:?}");
        }
    }

    #[test]
    fn closes_inherited_fds_as_portable_pty_does() {
        let file = std::fs::File::open("/dev/null").unwrap();
        let fd = file.as_raw_fd();
        // Inheritable, as a library might leave one
        assert_eq!(unsafe { libc::fcntl(fd, libc::F_SETFD, 0) }, 0);
        let cmd = sh(
            &format!("[ -e /dev/fd/{fd} ] && echo leaked || echo closed"),
            "/",
        );
        for (way, start) in ways(None) {
            let Some((out, _)) = run(&cmd, start) else {
                continue;
            };
            assert!(out.lines().any(|l| l == "closed"), "{way} {out:?}");
        }
    }

    #[test]
    fn dies_of_a_signal_the_parent_blocks() {
        use std::os::unix::process::ExitStatusExt;
        let mut term: libc::sigset_t = unsafe { std::mem::zeroed() };
        let mut was: libc::sigset_t = unsafe { std::mem::zeroed() };
        unsafe {
            libc::sigemptyset(&mut term);
            libc::sigaddset(&mut term, libc::SIGTERM);
            libc::pthread_sigmask(libc::SIG_BLOCK, &term, &mut was);
        }
        let statuses: Vec<_> = ways(None)
            .into_iter()
            .filter_map(|(way, start)| Some((way, run(&sh("kill -TERM $$", "/"), start)?.1)))
            .collect();
        unsafe { libc::pthread_sigmask(libc::SIG_SETMASK, &was, std::ptr::null_mut()) };
        for (way, status) in statuses {
            assert_eq!(status.signal(), Some(libc::SIGTERM), "{way}");
        }
    }

    #[test]
    fn places_fd3_on_the_child_and_closes_the_rest() {
        use std::os::unix::net::UnixStream;
        let file = std::fs::File::open("/dev/null").unwrap();
        // Clear of fd 3, and inheritable, as F_DUPFD leaves it
        let other = unsafe { libc::fcntl(file.as_raw_fd(), libc::F_DUPFD, 10) };
        assert!(other >= 0, "{}", io::Error::last_os_error());
        let _other = unsafe { OwnedFd::from_raw_fd(other) };
        let cmd = sh(
            &format!("[ -e /dev/fd/{other} ] && echo leaked; echo through3 >&3; exit 4"),
            "/",
        );
        for way in ["spawned", "forked"] {
            let (mut parent, child) = UnixStream::pair().unwrap();
            let (_, start) = ways(Some(child.as_fd()))
                .into_iter()
                .find(|(w, _)| *w == way)
                .unwrap();
            let Some((out, status)) = run(&cmd, start) else {
                continue;
            };
            drop(child);
            let mut through = String::new();
            parent.read_to_string(&mut through).unwrap();
            assert_eq!(through, "through3\n", "{way} {out:?}");
            assert_eq!(status.code(), Some(4), "{way} {out:?}");
            assert_eq!(out, "", "{way}");
        }
    }
}
