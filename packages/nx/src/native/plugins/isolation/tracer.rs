//! Starts a worker whose process tree logs what it reads, as
//! `isolation/read-tracing.ts` describes.

use std::collections::HashMap;
use std::ffi::OsString;
use std::io;
use std::path::{Path, PathBuf};

use super::launcher::socket_id;
use crate::native::plugins::recording::ReadLog;

/// Where the tracer for this platform is, and how its logs are read.
pub struct Tracer {
    /// The library injected into the worker, or on Windows the program that does it.
    pub library: PathBuf,
    pub log_dir: PathBuf,
    /// The first line of a log.
    pub log_header: String,
    /// Where macOS keeps copies of binaries that drop injected libraries.
    pub sip_dir: Option<String>,
    /// The worker's entry script. Its absence from a log means tracing never started.
    pub worker_script: String,
    /// Directories that change for reasons unrelated to what a plugin computes.
    pub ignored_dirs: Vec<String>,
}

/// A worker's read log, whose file goes once nothing reads it.
pub struct TraceLog {
    path: PathBuf,
    pub log: ReadLog,
}

impl Drop for TraceLog {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

impl Tracer {
    pub fn open(&self) -> anyhow::Result<TraceLog> {
        std::fs::create_dir_all(&self.log_dir)?;
        let path = self.log_dir.join(format!("{}.log", socket_id()));
        // The Linux and macOS tracers append to the log and never create it.
        std::fs::write(&path, &self.log_header)?;
        let log = ReadLog::new(
            path.to_string_lossy().into_owned(),
            self.worker_script.clone(),
            self.ignored_dirs.clone(),
        );
        log.map(|log| TraceLog {
            path: path.clone(),
            log,
        })
        .inspect_err(|_| {
            let _ = std::fs::remove_file(&path);
        })
    }

    /// The program and arguments that run `program` traced into `log`.
    #[cfg_attr(not(target_os = "macos"), allow(unused_variables))]
    pub fn wrap(
        &self,
        program: &str,
        args: Vec<OsString>,
        env: &mut HashMap<String, String>,
        log: &TraceLog,
    ) -> io::Result<(OsString, Vec<OsString>)> {
        let log_path = &log.path;
        env.insert(
            "FSTRACE_OUT".into(),
            log_path.to_string_lossy().into_owned(),
        );
        #[cfg(target_os = "macos")]
        {
            preload(env, "DYLD_INSERT_LIBRARIES", &self.library, ':');
            // The worker opens the log when the host is about to read it.
            env.insert("FSTRACE_BUFFER".into(), "1".into());
            if let Some(dir) = &self.sip_dir {
                env.insert("FSTRACE_SIP_DIR".into(), dir.clone());
            }
            Ok((program.into(), args))
        }
        #[cfg(target_os = "linux")]
        {
            preload(env, "LD_PRELOAD", &self.library, ' ');
            let launcher = self.library.with_file_name("fstrace-linux");
            let traced = [OsString::from("trace"), log_path.into(), program.into()];
            Ok((launcher.into(), traced.into_iter().chain(args).collect()))
        }
        #[cfg(windows)]
        {
            let command: Vec<String> = std::iter::once(program.to_string())
                .chain(args.iter().map(|arg| arg.to_string_lossy().into_owned()))
                .map(|arg| quote_windows_arg(&arg))
                .collect();
            Ok((
                self.library.clone().into(),
                vec!["trace".into(), log_path.into(), command.join(" ").into()],
            ))
        }
        #[cfg(not(any(target_os = "macos", target_os = "linux", windows)))]
        Err(io::ErrorKind::Unsupported.into())
    }
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn preload(env: &mut HashMap<String, String>, name: &str, library: &Path, separator: char) {
    let library = library.to_string_lossy();
    let value = match env.get(name).filter(|others| !others.is_empty()) {
        Some(others) => format!("{library}{separator}{others}"),
        None => library.into_owned(),
    };
    env.insert(name.into(), value);
}

/// Quotes one argument the way `CommandLineToArgvW` reads it back.
#[cfg(any(windows, test))]
fn quote_windows_arg(arg: &str) -> String {
    if !arg.is_empty() && !arg.contains(|c: char| c.is_whitespace() || c == '"') {
        return arg.to_string();
    }
    let mut quoted = String::from('"');
    let mut backslashes = 0;
    for c in arg.chars() {
        if c == '\\' {
            backslashes += 1;
            continue;
        }
        let escapes = if c == '"' {
            backslashes * 2 + 1
        } else {
            backslashes
        };
        quoted.push_str(&"\\".repeat(escapes));
        quoted.push(c);
        backslashes = 0;
    }
    quoted + &"\\".repeat(backslashes * 2) + "\""
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quotes_arguments_for_windows() {
        for (arg, quoted) in [
            (r"C:\a", r"C:\a"),
            ("", r#""""#),
            (r"C:\a b\", r#""C:\a b\\""#),
            (r#"a\"b"#, r#""a\\\"b""#),
        ] {
            assert_eq!(quote_windows_arg(arg), quoted);
        }
    }
}
