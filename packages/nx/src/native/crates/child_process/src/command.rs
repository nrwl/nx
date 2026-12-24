use std::io;
use std::path::{Path, PathBuf};

/// A finished command's exit code and output
#[derive(Debug)]
pub struct Output {
    /// `None` when a signal ended it
    pub code: Option<i32>,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
}

impl Output {
    pub fn success(&self) -> bool {
        self.code == Some(0)
    }
}

/// A subset of `std::process::Command` that also runs on WASM, where the host
/// starts the process. No `Debug`, which would print the env.
#[derive(Clone)]
pub struct Command {
    program: String,
    args: Vec<String>,
    current_dir: Option<PathBuf>,
    envs: Vec<(String, String)>,
    shell: bool,
}

impl Command {
    pub fn new(program: impl Into<String>) -> Self {
        Self {
            program: program.into(),
            args: Vec::new(),
            current_dir: None,
            envs: Vec::new(),
            shell: false,
        }
    }

    /// Runs `line` with the OS shell, `sh -c` or `cmd /C`, as Node's
    /// `shell: true` does. Arguments are appended to it unquoted.
    pub fn shell(line: impl Into<String>) -> Self {
        Self {
            shell: true,
            ..Self::new(line)
        }
    }

    pub fn arg(&mut self, arg: impl Into<String>) -> &mut Self {
        self.args.push(arg.into());
        self
    }

    pub fn args<I: IntoIterator<Item = S>, S: Into<String>>(&mut self, args: I) -> &mut Self {
        self.args.extend(args.into_iter().map(Into::into));
        self
    }

    pub fn current_dir(&mut self, dir: impl AsRef<Path>) -> &mut Self {
        self.current_dir = Some(dir.as_ref().to_path_buf());
        self
    }

    /// Adds to the env the command inherits.
    pub fn env(&mut self, key: impl Into<String>, value: impl Into<String>) -> &mut Self {
        self.envs.push((key.into(), value.into()));
        self
    }

    pub fn get_program(&self) -> &str {
        &self.program
    }

    pub fn get_args(&self) -> &[String] {
        &self.args
    }

    pub fn get_current_dir(&self) -> Option<&Path> {
        self.current_dir.as_deref()
    }

    pub fn get_envs(&self) -> &[(String, String)] {
        &self.envs
    }

    pub fn is_shell(&self) -> bool {
        self.shell
    }

    /// Runs the command and waits for it. On WASM, through the runner given to
    /// [`set_wasm_runner`].
    pub fn output(&self) -> io::Result<Output> {
        #[cfg(not(target_arch = "wasm32"))]
        {
            let mut command = self.std_command();
            if let Some(dir) = &self.current_dir {
                command.current_dir(dir);
            }
            command.envs(self.envs.iter().map(|(key, value)| (key, value)));
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                command.creation_flags(winapi::um::winbase::CREATE_NO_WINDOW);
            }
            let output = command.output()?;
            Ok(Output {
                code: output.status.code(),
                stdout: output.stdout,
                stderr: output.stderr,
            })
        }
        #[cfg(target_arch = "wasm32")]
        {
            let run = WASM_RUNNER.get().ok_or_else(|| {
                io::Error::new(io::ErrorKind::Unsupported, "No runner to start processes")
            })?;
            run(self)
        }
    }

    #[cfg(not(target_arch = "wasm32"))]
    fn std_command(&self) -> std::process::Command {
        if !self.shell {
            let mut command = std::process::Command::new(&self.program);
            command.args(&self.args);
            return command;
        }
        let line = std::iter::once(&self.program)
            .chain(&self.args)
            .map(String::as_str)
            .collect::<Vec<_>>()
            .join(" ");
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            let mut command = std::process::Command::new(
                std::env::var("COMSPEC").unwrap_or_else(|_| "cmd.exe".to_string()),
            );
            command.arg("/C");
            // Rust escapes inner quotes as \" when it quotes an argument, and
            // `cmd /C` keeps that escape, so any quoted token inside the line
            // reaches its program mangled. Hand cmd the raw line wrapped in one
            // outer quote pair instead, which it strips as documented for /C.
            if line.contains('"') {
                command.raw_arg(format!("\"{line}\""));
            } else {
                command.arg(line);
            }
            command
        }
        #[cfg(not(windows))]
        {
            let mut command = std::process::Command::new("sh");
            command.arg("-c").arg(line);
            command
        }
    }
}

/// Starts a process for WASM, which can't
#[cfg(target_arch = "wasm32")]
pub type WasmRunner = fn(&Command) -> io::Result<Output>;

#[cfg(target_arch = "wasm32")]
static WASM_RUNNER: std::sync::OnceLock<WasmRunner> = std::sync::OnceLock::new();

#[cfg(target_arch = "wasm32")]
pub fn set_wasm_runner(runner: WasmRunner) {
    let _ = WASM_RUNNER.set(runner);
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn returns_the_exit_code_and_both_outputs() {
        let output = Command::new("sh")
            .arg("-c")
            .args(["printf out; printf err >&2; exit 3"])
            .output()
            .unwrap();
        assert_eq!(output.code, Some(3));
        assert!(!output.success());
        assert_eq!(output.stdout, b"out");
        assert_eq!(output.stderr, b"err");
    }

    #[test]
    fn passes_arguments_without_a_shell() {
        let output = Command::new("printf")
            .args(["%s", "$HOME"])
            .output()
            .unwrap();
        assert!(output.success());
        assert_eq!(output.stdout, b"$HOME");
    }

    #[test]
    fn runs_a_shell_line_in_its_dir_with_its_env() {
        let dir = dunce::canonicalize(std::env::temp_dir()).unwrap();
        let output = Command::shell("printf '%s %s'")
            .arg("\"$NX_COMMAND_TEST\"")
            .arg("\"$(pwd -P)\"")
            .current_dir(&dir)
            .env("NX_COMMAND_TEST", "a b")
            .output()
            .unwrap();
        assert!(output.success());
        assert_eq!(
            String::from_utf8(output.stdout).unwrap(),
            format!("a b {}", dir.display())
        );
    }
}
