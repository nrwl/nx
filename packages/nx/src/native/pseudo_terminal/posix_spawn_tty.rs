//! Starts a pty command with posix_spawn, reproducing portable_pty's
//! `spawn_command`. Its fork copies the parent's page tables, which costs
//! tens of milliseconds in a large Node process.

use std::collections::BTreeSet;
use std::ffi::{CString, OsStr, OsString};
use std::io;
use std::os::raw::{c_char, c_int};
use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use portable_pty::CommandBuilder;

type FileActionPath =
    unsafe extern "C" fn(*mut libc::posix_spawn_file_actions_t, *const c_char) -> c_int;
type FileActionFd = unsafe extern "C" fn(*mut libc::posix_spawn_file_actions_t, c_int) -> c_int;

/// Looked up at runtime: the published binary links an older glibc
fn addchdir() -> Option<FileActionPath> {
    static F: OnceLock<Option<usize>> = OnceLock::new();
    let f = *F.get_or_init(|| lookup(c"posix_spawn_file_actions_addchdir_np"));
    f.map(|p| unsafe { std::mem::transmute::<usize, FileActionPath>(p) })
}

fn addclosefrom() -> Option<FileActionFd> {
    static F: OnceLock<Option<usize>> = OnceLock::new();
    let f = *F.get_or_init(|| lookup(c"posix_spawn_file_actions_addclosefrom_np"));
    f.map(|p| unsafe { std::mem::transmute::<usize, FileActionFd>(p) })
}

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

fn env_of(cmd: &CommandBuilder) -> Option<Vec<CString>> {
    let mut keys: BTreeSet<OsString> = std::env::vars_os().map(|(k, _)| k).collect();
    keys.insert("SHELL".into());
    keys.extend(cmd.iter_extra_env_as_str().map(|(k, _)| OsString::from(k)));
    let mut env = Vec::with_capacity(keys.len());
    for key in keys {
        let shell;
        let value = match cmd.get_env(&key) {
            Some(value) => value,
            // portable_pty's default when the env has none
            None if key == "SHELL" => {
                shell = OsString::from(cmd.get_shell());
                &shell
            }
            None => continue,
        };
        let mut entry = key.as_bytes().to_vec();
        entry.push(b'=');
        entry.extend_from_slice(value.as_bytes());
        env.push(cstring(&entry)?);
    }
    Some(env)
}

/// `None` when posix_spawn cannot set the child up as portable_pty would;
/// the caller then forks with portable_pty
pub fn spawn(cmd: &CommandBuilder, tty: &Path) -> Option<io::Result<u32>> {
    let addchdir = addchdir()?;
    // portable_pty's fork closes every fd from 3 up
    let addclosefrom = addclosefrom()?;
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
            let flags = libc::POSIX_SPAWN_SETSID
                | libc::POSIX_SPAWN_SETSIGDEF
                | libc::POSIX_SPAWN_SETSIGMASK;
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
                || addclosefrom(&mut actions, 3) != 0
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

/// Waits for a child started by [`spawn`]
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

    /// `None` where libc can't posix_spawn the child, as glibc < 2.34 can't
    fn run(script: &str, cwd: &str) -> Option<(String, std::process::ExitStatus)> {
        run_with(script, cwd, |_| {})
    }

    fn run_with(
        script: &str,
        cwd: &str,
        configure: impl FnOnce(&mut CommandBuilder),
    ) -> Option<(String, std::process::ExitStatus)> {
        let _real_pty = super::super::pseudo_terminal::lock_real_pty();
        let pair = NativePtySystem::default()
            .openpty(PtySize::default())
            .unwrap();
        let tty = pair.master.tty_name().unwrap();
        let mut cmd = CommandBuilder::new("sh");
        cmd.arg("-c");
        cmd.arg(script);
        cmd.cwd(cwd);
        cmd.env("NX_SPAWN_TEST", "42");
        configure(&mut cmd);
        let pid = spawn(&cmd, &tty)?.unwrap();
        let mut reader = pair.master.try_clone_reader().unwrap();
        drop(pair.slave);
        let status = wait(pid).unwrap();
        let mut out = String::new();
        let mut buf = [0u8; 4096];
        // EIO once the child's side closes
        while let Ok(n) = reader.read(&mut buf) {
            if n == 0 {
                break;
            }
            out.push_str(&String::from_utf8_lossy(&buf[..n]));
        }
        Some((out.replace('\r', ""), status))
    }

    #[test]
    fn child_leads_a_session_on_its_controlling_tty() {
        let Some((out, status)) = run(
            r#"[ "$(ps -o sid= -p $$ | tr -d ' ')" = "$$" ] && echo leader; [ "$(ps -o tpgid= -p $$ | tr -d ' ')" = "$$" ] && echo foreground; : > /dev/tty && echo ctty; echo "cwd=$(pwd) env=$NX_SPAWN_TEST"; exit 3"#,
            "/tmp",
        ) else {
            return;
        };
        assert_eq!(status.code(), Some(3), "{out}");
        for line in ["leader", "foreground", "ctty", "cwd=/tmp env=42"] {
            assert!(
                out.lines().any(|l| l == line),
                "missing {line:?} in {out:?}"
            );
        }
    }

    #[test]
    fn reports_a_signal_exit() {
        use std::os::unix::process::ExitStatusExt;
        let Some((_, status)) = run("kill -TERM $$", "/") else {
            return;
        };
        assert_eq!(status.signal(), Some(libc::SIGTERM));
    }

    #[test]
    fn dies_of_sigpipe_although_the_parent_ignores_it() {
        use std::os::unix::process::ExitStatusExt;
        let Some((_, status)) = run("kill -PIPE $$", "/") else {
            return;
        };
        assert_eq!(status.signal(), Some(libc::SIGPIPE));
    }

    #[test]
    fn sets_shell_as_portable_pty_does_when_the_env_has_none() {
        let mut expected = String::new();
        let Some((out, _)) = run_with(r#"echo "shell=$SHELL""#, "/", |cmd| {
            cmd.env_remove("SHELL");
            expected = cmd.get_shell();
        }) else {
            return;
        };
        assert!(!expected.is_empty());
        assert!(
            out.lines().any(|l| l == format!("shell={expected}")),
            "{out:?}"
        );
    }

    #[test]
    fn closes_inherited_fds_as_portable_pty_does() {
        use std::os::fd::AsRawFd;
        let file = std::fs::File::open("/dev/null").unwrap();
        let fd = file.as_raw_fd();
        // Inheritable, as a library might leave one
        assert_eq!(unsafe { libc::fcntl(fd, libc::F_SETFD, 0) }, 0);
        let Some((out, _)) = run(
            &format!("[ -e /proc/self/fd/{fd} ] && echo leaked || echo closed"),
            "/",
        ) else {
            return;
        };
        assert!(out.lines().any(|l| l == "closed"), "{out:?}");
    }
}
