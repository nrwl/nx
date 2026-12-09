//! How the client starts a daemon.

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use super::error::Result;

/// How to start a daemon.
#[napi(object, js_name = "NativeDaemonLauncher")]
#[derive(Debug, Clone)]
pub struct DaemonLauncher {
    pub program: PathBuf,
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
        let mut command = Command::new(&self.program);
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
