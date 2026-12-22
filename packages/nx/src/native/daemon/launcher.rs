//! How the client starts a daemon.

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use super::error::Result;
use crate::hasher::hash;
use crate::utils::owned_dir::ensure_owned_private_dir;

/// How to start a daemon.
#[derive(Debug, Clone)]
pub struct DaemonLauncher {
    pub program: PathBuf,
    /// Runs a copy of `program` from this directory. Windows cannot delete a
    /// running executable, so one in node_modules makes `npm ci` fail.
    pub copy_to: Option<PathBuf>,
    pub args: Vec<String>,
    pub cwd: PathBuf,
    pub log_file: PathBuf,
}

impl DaemonLauncher {
    /// Starts the daemon detached from this process, writing its output to
    /// the log file. `env`, when given, replaces this process's environment.
    pub(crate) fn spawn(
        &self,
        env: Option<&HashMap<String, String>>,
        daemon_dir: &Path,
    ) -> Result<std::process::Child> {
        use std::process::{Command, Stdio};

        std::fs::create_dir_all(daemon_dir)?;
        let log = || {
            std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(&self.log_file)
        };
        // Made at each start, because `nx reset` and other clients delete copies.
        let copy = self
            .copy_to
            .as_deref()
            .and_then(|directory| copy_into(directory, &self.program));
        let mut command = Command::new(copy.as_ref().unwrap_or(&self.program));
        command
            .args(&self.args)
            .current_dir(&self.cwd)
            .stdin(Stdio::null())
            .stdout(log()?)
            .stderr(log()?);
        if let Some(env) = env {
            command.env_clear().envs(env);
        }
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            // A session of its own, as `detached: true` gives the TS client's
            // daemon, so the terminal's signals do not reach it.
            unsafe {
                command.pre_exec(|| nix::unistd::setsid().map(|_| ()).map_err(Into::into));
            }
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const DETACHED_PROCESS: u32 = 0x0000_0008;
            const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
            command.creation_flags(DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP);
        }
        Ok(command.spawn()?)
    }
}

/// The copy of `program` in `directory`, made unless it is current. `None` when
/// it cannot be made.
fn copy_into(directory: &Path, program: &Path) -> Option<PathBuf> {
    ensure_owned_private_dir(directory).ok()?;
    let metadata = std::fs::metadata(program).ok()?;
    let modified = metadata
        .modified()
        .ok()?
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?
        .as_nanos();
    let prefix = format!("{}-", hash(program.as_os_str().as_encoded_bytes()));
    let suffix = format!("-{}", program.file_name()?.to_str()?);
    let version = hash(format!("{}-{modified}", metadata.len()).as_bytes());
    let name = format!("{prefix}{version}{suffix}");
    let copy = directory.join(&name);
    if copy.exists() {
        return Some(copy);
    }

    let partial = directory.join(format!("{name}.{}", std::process::id()));
    match std::fs::copy(program, &partial).and_then(|_| std::fs::rename(&partial, &copy)) {
        Ok(()) => remove_old_copies(directory, &prefix, &suffix, &name),
        Err(_) => {
            let _ = std::fs::remove_file(&partial);
        }
    }
    // Another process can have made the copy first.
    copy.exists().then_some(copy)
}

fn remove_old_copies(directory: &Path, prefix: &str, suffix: &str, current: &str) {
    for entry in std::fs::read_dir(directory).into_iter().flatten().flatten() {
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        if name.starts_with(prefix) && name.ends_with(suffix) && name != current {
            // Fails while a daemon runs it.
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::daemon::error::DaemonClientError;
    use std::fs;
    use std::io::ErrorKind;
    use tempfile::TempDir;

    fn names(directory: &Path) -> Vec<PathBuf> {
        fs::read_dir(directory)
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .collect()
    }

    #[test]
    fn reuses_the_copy_until_the_program_changes() {
        let temp = TempDir::new().unwrap();
        let (program, cache) = (temp.path().join("nx.exe"), temp.path().join("cache"));
        fs::write(&program, "old").unwrap();

        let old = copy_into(&cache, &program).unwrap();
        assert_eq!(fs::read_to_string(&old).unwrap(), "old");
        assert!(old.to_str().unwrap().ends_with("-nx.exe"));
        assert_eq!(copy_into(&cache, &program), Some(old.clone()));

        fs::write(&program, "newer").unwrap();
        let new = copy_into(&cache, &program).unwrap();
        assert_ne!(new, old);
        assert_eq!(fs::read_to_string(&new).unwrap(), "newer");
        assert_eq!(names(&cache), [new]);
    }

    #[test]
    fn keeps_the_copies_of_other_installs() {
        let temp = TempDir::new().unwrap();
        let cache = temp.path().join("cache");
        for workspace in ["a", "b"] {
            fs::create_dir(temp.path().join(workspace)).unwrap();
            let program = temp.path().join(workspace).join("nx.exe");
            fs::write(&program, "nx").unwrap();
            copy_into(&cache, &program).unwrap();
        }
        assert_eq!(names(&cache).len(), 2);
    }

    #[test]
    fn makes_no_copy_without_a_usable_directory() {
        let temp = TempDir::new().unwrap();
        let (program, cache) = (temp.path().join("nx.exe"), temp.path().join("cache"));
        fs::write(&program, "nx").unwrap();
        fs::write(&cache, "not a directory").unwrap();
        assert_eq!(copy_into(&cache, &program), None);
    }

    #[cfg(unix)]
    #[test]
    fn starts_again_after_its_copy_was_deleted() {
        use std::os::unix::fs::PermissionsExt;

        let temp = TempDir::new().unwrap();
        let (program, cache) = (temp.path().join("nx"), temp.path().join("cache"));
        fs::write(&program, "#!/bin/sh\necho \"$0\"\n").unwrap();
        fs::set_permissions(&program, fs::Permissions::from_mode(0o755)).unwrap();
        let launcher = DaemonLauncher {
            program,
            copy_to: Some(cache.clone()),
            args: vec![],
            cwd: temp.path().into(),
            log_file: temp.path().join("daemon.log"),
        };

        for _ in 0..2 {
            let mut child = loop {
                match launcher.spawn(None, temp.path()) {
                    // A fork in another test can briefly hold the new copy open.
                    Err(DaemonClientError::Io(e)) if e.kind() == ErrorKind::ExecutableFileBusy => {}
                    result => break result.unwrap(),
                }
            };
            assert!(child.wait().unwrap().success());
            fs::remove_dir_all(&cache).unwrap();
        }

        let log = fs::read_to_string(&launcher.log_file).unwrap();
        assert_eq!(log.lines().count(), 2);
        for ran in log.lines() {
            assert!(Path::new(ran).starts_with(&cache), "{ran}");
        }
    }
}
