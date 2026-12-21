//! `NativeRunningTask`: the JS handle for a continuous task this thread runs

use std::rc::Rc;

use futures::future::LocalBoxFuture;
use napi::Either;

use super::Forwarded;
use crate::native::tasks::graph::TaskIdx;
use crate::native::tasks::orchestrator::Orchestrator;

/// The `RunningTask` a caller of `startContinuousTask` keeps: each call
/// resolves once the handle has heard it
pub trait JsHandle {
    fn output(&self, output: &str, is_command_header: bool) -> LocalBoxFuture<'_, ()>;
    /// After its output
    fn exit(&self, code: i32, terminal_output: &str) -> LocalBoxFuture<'_, ()>;
}

impl Orchestrator {
    /// The output of a task a JS handle stands for, in order, while JS wants it
    pub(in crate::native::tasks::orchestrator) fn watch_continuous_output(
        self: &Rc<Self>,
        task: TaskIdx,
        js_handle: Rc<dyn JsHandle>,
    ) {
        let watch = self.launcher.spawned(task).and_then(|h| h.watch_output());
        let Some((mut chunks, drained_tx)) = watch else {
            return;
        };
        self.continuous.add_js_handle(task, Rc::clone(&js_handle));
        self.background.spawn(async move {
            while let Some(forwarded) = chunks.recv().await {
                match forwarded {
                    Forwarded::Chunk(output, header) => {
                        js_handle.output(&output, header).await;
                    }
                    Forwarded::Flush(flushed) => {
                        let _ = flushed.send(());
                    }
                }
            }
            let _ = drained_tx.send(());
        });
    }

    /// Whether a JS handle reads its task's output: JS stops it once nothing
    /// subscribed in the turn the handle was returned
    pub fn want_continuous_output(&self, task: TaskIdx, wanted: bool) {
        if let Some(handle) = self.launcher.spawned(task) {
            handle.output_wanted.set(wanted);
        }
    }

    /// A JS handle's `kill`, for a continuous task this thread runs or watches
    pub async fn kill_continuous_task(
        self: &Rc<Self>,
        task: TaskIdx,
        signal: Option<&Either<String, i32>>,
    ) {
        if !self.launcher.kill_spawned(task, signal).await {
            self.detach_shared_task(task);
        }
    }

    /// Resolves once the exit of a continuous task this thread started or
    /// watches is handled, and no command it left runs
    pub async fn continuous_task_exit_handled(&self, task: TaskIdx) {
        self.continuous.exit_and_commands_handled(task).await;
    }
}
