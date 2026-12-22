use std::io;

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
/// starts the process
pub struct Command {
    program: String,
    args: Vec<String>,
}

impl Command {
    pub fn new(program: impl Into<String>) -> Self {
        Self {
            program: program.into(),
            args: Vec::new(),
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

    /// Runs the command without a shell and waits for it. On WASM, only on the
    /// JS thread, through the runner given to [`set_wasm_runner`].
    pub fn output(&self) -> io::Result<Output> {
        #[cfg(not(target_arch = "wasm32"))]
        {
            let mut command = std::process::Command::new(&self.program);
            command.args(&self.args);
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
            run(&self.program, &self.args)
        }
    }
}

/// Starts a process for WASM, which can't
#[cfg(target_arch = "wasm32")]
pub type WasmRunner = fn(&str, &[String]) -> io::Result<Output>;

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
}
