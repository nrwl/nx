use std::collections::HashMap;

use super::super::output::output_style::CommandStyle;
use super::JsError;

pub struct CommandsPlan {
    pub commands: Vec<String>,
    /// The `> command` line printed before each command
    pub headers: Vec<String>,
    pub cwd: String,
    pub env: HashMap<String, String>,
    pub stream_output: bool,
    /// `ParallelRunningTasks` runs them, unless a lone one gets a pty
    pub parallel: bool,
    /// run-commands' `tty` option, for a pseudo terminal
    pub tty: Option<bool>,
    /// run-commands' `prefix`, `prefixColor`, `color` and `bgColor`, by command
    pub styles: Vec<CommandStyle>,
    /// run-commands' `readyWhen`: the task ends once every one is printed
    pub ready_when: Vec<String>,
    /// `NX_PREFIX_OUTPUT`: streamed lines start with this project's name
    pub prefix: Option<String>,
    /// `normalizeOptions`' warnings, which `runTask` prints after the
    /// command line, or writes into the task's pane under the TUI
    pub warnings: Vec<String>,
    /// The fs error JS throws as it builds the env, for the run to report
    pub env_error: Option<String>,
}

/// A task's plan, which Rust runs
#[derive(Debug)]
pub enum TaskPlan {
    Commands(CommandsPlan),
    Fork(ForkPlan),
    /// `nx:noop`: `runTask` starts and prints nothing for it
    Noop,
    /// What `runTask` catches: it logs the error and fails the task
    /// without starting it
    Thrown {
        error: JsError,
        /// What `normalizeOptions` warned of before the throw
        warnings: Vec<String>,
        /// What `runCommands` wrapped, which it logs first when verbose
        cause: Option<JsError>,
    },
}

impl TaskPlan {
    /// The host prints its output at its exit, unless nothing ran or the run
    /// printed it, as a fork writing its own output does
    pub fn printed_by_host(&self) -> bool {
        match self {
            TaskPlan::Noop | TaskPlan::Thrown { .. } => false,
            TaskPlan::Fork(plan) => plan.output_path.is_none(),
            TaskPlan::Commands(_) => true,
        }
    }
}

/// A JS executor run in `run-executor.js`, forked with an IPC channel
pub struct ForkPlan {
    /// `forkedNodeArgv(cli)`
    pub argv: Vec<String>,
    pub cwd: String,
    pub env: HashMap<String, String>,
    /// `{ targetDescription, overrides, taskGraph, isVerbose }`, as JSON
    pub message: String,
    pub stream_output: bool,
    /// Run on a pty, as `forkProcess` decides
    pub pty: bool,
    /// The pty's header, `nx run …`
    pub command_label: Option<String>,
    /// `NX_PREFIX_OUTPUT`: streamed lines start with this project's name
    pub prefix: Option<String>,
    /// `forkProcessDirectOutputCapture`: the child writes its output here, and
    /// to Nx's own stdout and stderr when it streams
    pub output_path: Option<String>,
}

// Commands, argv, messages and envs may hold secrets
impl std::fmt::Debug for CommandsPlan {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let (commands, vars) = (self.commands.len(), self.env.len());
        write!(f, "CommandsPlan({commands} commands, {vars} vars)")
    }
}

impl std::fmt::Debug for ForkPlan {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "ForkPlan({} vars)", self.env.len())
    }
}
