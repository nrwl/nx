//! What runs a planned task: a file for each JS `RunningTask` class this
//! ports, and the `RunningTask` and child reading they share

use std::rc::Rc;

use super::{CLOSE_AFTER_KILL, DRAIN_AFTER_EXIT, TaskLauncher, uses_pty};
use crate::native::tasks::graph::TaskIdx;
use crate::native::tasks::orchestrator::command_planning::{CommandsPlan, TaskPlan};
use crate::native::tasks::orchestrator::host::RunOutcome;
use crate::native::tasks::orchestrator::output::output_style::Prefixer;

mod batch_worker;
pub use batch_worker::BatchWorker;
mod child;
mod fork;
mod native_task;
mod noop;
mod parallel_tasks;
mod pty;
mod running_task;
mod serial_tasks;
mod shared_task;
pub(in crate::native::tasks::orchestrator) use native_task::JsHandle;
pub(in crate::native::tasks::orchestrator) use running_task::RunningTask;
use running_task::{Ended, Forwarded};
pub use shared_task::RunningTasksTable;

/// How a child's output reaches the terminal as it comes
#[derive(Clone, Copy)]
enum Stream<'a> {
    Off,
    Raw,
    /// `addPrefixTransformer()`: non-empty lines only
    #[cfg_attr(not(unix), allow(dead_code))]
    Lines,
    /// `NX_PREFIX_OUTPUT`: non-empty lines after the project's name
    #[cfg_attr(not(unix), allow(dead_code))]
    Prefixed(&'a Rc<Prefixer>),
}

impl Stream<'_> {
    fn of(stream_output: bool) -> Self {
        if stream_output {
            Stream::Raw
        } else {
            Stream::Off
        }
    }

    /// For a reader that outlives the borrow: the prefixer, or the stream
    fn detach(self) -> (Option<Rc<Prefixer>>, Stream<'static>) {
        match self {
            Stream::Off => (None, Stream::Off),
            Stream::Raw => (None, Stream::Raw),
            Stream::Lines => (None, Stream::Lines),
            Stream::Prefixed(prefixer) => (Some(Rc::clone(prefixer)), Stream::Off),
        }
    }
}

impl TaskLauncher {
    pub(super) async fn run_spawned(
        self: &Rc<Self>,
        task: TaskIdx,
        plan: TaskPlan,
        is_last_task: bool,
        handle: Rc<RunningTask>,
    ) -> anyhow::Result<RunOutcome> {
        let _ended = Ended(&handle);
        let outcome = match &plan {
            TaskPlan::Commands(plan) if plan.commands.is_empty() => Ok(self.run_no_commands(task)),
            TaskPlan::Commands(plan) => {
                let pty = uses_pty(
                    self.config.pty_supported,
                    self.config.tui_enabled,
                    is_last_task,
                    plan,
                    self.graph[task].is_continuous(),
                );
                if plan.parallel && !pty {
                    debug_assert!(plan.env_error.is_none(), "`throw_env_error` throws it");
                    self.run_parallel(task, plan, &handle).await
                } else {
                    self.run_commands(task, plan, pty, &handle).await
                }
            }
            TaskPlan::Fork(plan) => self.run_fork(task, plan, &handle).await,
            TaskPlan::Noop => Ok(TaskLauncher::run_noop()),
            TaskPlan::Thrown { error, cause, .. } => Ok(self.run_thrown(error, cause.as_ref())),
        };
        // A `readyWhen` match ends the run with commands still running, which
        // a kill still reaches, as in `ParallelRunningTasks`
        if !handle.commands_left() {
            self.spawned.borrow_mut().remove(&task);
        }
        outcome
    }
}
