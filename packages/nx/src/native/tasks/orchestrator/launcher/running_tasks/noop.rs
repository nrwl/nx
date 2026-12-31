//! `NoopChildProcess`: a task whose result is known before anything starts

use super::TaskLauncher;
use crate::native::tasks::graph::TaskIdx;
use crate::native::tasks::orchestrator::command_planning::JsError;
use crate::native::tasks::orchestrator::host::RunOutcome;

impl TaskLauncher {
    /// `nx:noop`
    pub(super) fn run_noop() -> RunOutcome {
        RunOutcome {
            code: 0,
            terminal_output: String::new(),
        }
    }

    /// `runCommands`' `NoopChildProcess`, which `runTask` gives a pane
    pub(super) fn run_no_commands(&self, task: TaskIdx) -> RunOutcome {
        if let Some(tui) = &self.config.tui {
            tui.register_running_plain_task(self.id(task));
        }
        Self::run_noop()
    }

    /// What `runTask` caught, which fails the task without starting it
    pub(super) fn run_thrown(&self, error: &JsError, cause: Option<&JsError>) -> RunOutcome {
        if let Some(cause) = cause
            && self.config.process_env.is("NX_VERBOSE_LOGGING", "true")
        {
            tracing::error!("{}", cause.message);
        }
        tracing::error!("{}", error.message);
        RunOutcome {
            code: 1,
            terminal_output: error.message.clone(),
        }
    }
}
