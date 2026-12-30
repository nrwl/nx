use std::collections::HashMap;

use nx_core::pseudo_terminal::pseudo_terminal::{PseudoTerminal, PseudoTerminalOptions};

use super::child_process::ChildProcess;

#[napi]
pub struct RustPseudoTerminal {
    pseudo_terminal: PseudoTerminal,
}

#[napi]
impl RustPseudoTerminal {
    #[napi(constructor)]
    pub fn new() -> napi::Result<Self> {
        let pseudo_terminal = PseudoTerminal::new(PseudoTerminalOptions::default())?;

        Ok(Self { pseudo_terminal })
    }

    #[allow(clippy::too_many_arguments)]
    #[napi]
    pub fn run_command(
        &mut self,
        command: String,
        command_dir: Option<String>,
        js_env: Option<HashMap<String, String>>,
        exec_argv: Option<Vec<String>>,
        quiet: Option<bool>,
        tty: Option<bool>,
        command_label: Option<String>,
    ) -> napi::Result<ChildProcess> {
        Ok(self
            .pseudo_terminal
            .run_command(
                command,
                command_dir,
                js_env,
                exec_argv,
                quiet,
                tty,
                command_label,
            )?
            .into())
    }

    /// This allows us to run a pseudoterminal with a fake node ipc channel
    /// this makes it possible to be backwards compatible with the old implementation
    #[allow(clippy::too_many_arguments)]
    #[napi]
    pub fn fork(
        &mut self,
        id: String,
        fork_script: String,
        pseudo_ipc_path: String,
        command_dir: Option<String>,
        js_env: Option<HashMap<String, String>>,
        exec_argv: Option<Vec<String>>,
        quiet: bool,
        command_label: Option<String>,
    ) -> napi::Result<ChildProcess> {
        Ok(self
            .pseudo_terminal
            .fork(
                id,
                fork_script,
                pseudo_ipc_path,
                command_dir,
                js_env,
                exec_argv,
                quiet,
                command_label,
            )?
            .into())
    }

    /// Release the pty master and slave file descriptors. Idempotent, and a
    /// no-op while a command is still running.
    #[napi]
    pub fn shutdown(&mut self) {
        self.pseudo_terminal.shutdown();
    }
}
