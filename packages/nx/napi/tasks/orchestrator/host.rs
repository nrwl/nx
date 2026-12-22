//! The JS functions Rust calls: host calls, and a continuous task's handle

use futures::FutureExt;
use futures::future::LocalBoxFuture;
use napi::Status;
use napi::bindgen_prelude::Promise;
use napi::threadsafe_function::ThreadsafeFunction;
use nx_core::tasks::orchestrator::JsHandle;
use nx_core::tasks::orchestrator::host::{Host, StatusUpdate};
use nx_core::tasks::orchestrator::output::tui_summary::SummaryStatuses;
use nx_core::tasks::orchestrator::output::{self, Entry};
use nx_core::tasks::task_io::{TaskInputInfo, TaskOutputsUpdate, TaskPidUpdate};
use nx_core::{profiler, terminal};
use serde_json::Value;

use crate::tasks::task_io::ThreadedSubscribers;

#[napi(object)]
pub struct HostCall {
    pub kind: String,
    pub payload: Value,
}

/// Called `(call)`, not Node-style (`CalleeHandled = false`), and weak: a
/// pending call into the orchestrator keeps the event loop alive, not the host.
pub(super) type HostFn =
    ThreadsafeFunction<HostCall, Promise<Value>, HostCall, Status, false, true>;

/// What a JS handle to a continuous task hears: a chunk of output, or its exit
#[napi(object)]
pub struct ContinuousEvent {
    pub output: Option<String>,
    pub is_command_header: Option<bool>,
    pub exit: Option<ContinuousExit>,
}

#[napi(object)]
pub struct ContinuousExit {
    pub code: i32,
    pub terminal_output: String,
}

pub(super) type ContinuousEventFn =
    ThreadsafeFunction<ContinuousEvent, (), ContinuousEvent, Status, false, true>;

pub(super) struct TsfnJsHandle(pub(super) ContinuousEventFn);

impl JsHandle for TsfnJsHandle {
    fn output(&self, output: &str, is_command_header: bool) -> LocalBoxFuture<'_, ()> {
        let event = ContinuousEvent {
            output: Some(output.to_string()),
            is_command_header: Some(is_command_header),
            exit: None,
        };
        async move {
            let _ = self.0.call_async(event).await;
        }
        .boxed_local()
    }

    fn exit(&self, code: i32, terminal_output: &str) -> LocalBoxFuture<'_, ()> {
        let event = ContinuousEvent {
            output: None,
            is_command_header: None,
            exit: Some(ContinuousExit {
                code,
                terminal_output: terminal_output.to_string(),
            }),
        };
        async move {
            let _ = self.0.call_async(event).await;
        }
        .boxed_local()
    }
}

pub(super) struct TsfnHost {
    pub(super) call: HostFn,
    pub(super) colors: bool,
    /// The TUI owns the screen, and swallows what JS would have written
    pub(super) tui: bool,
    pub(super) task_io: ThreadedSubscribers,
    pub(super) summary: Option<SummaryStatuses>,
}

impl Host for TsfnHost {
    fn call(
        &self,
        kind: &'static str,
        payload: Value,
    ) -> LocalBoxFuture<'_, anyhow::Result<Value>> {
        async move {
            let start = profiler::start();
            let promise = self
                .call
                .call_async(HostCall {
                    kind: kind.to_string(),
                    payload,
                })
                .await
                .map_err(|e| anyhow::anyhow!("{}", e.reason))?;
            let result = promise.await.map_err(|e| anyhow::anyhow!("{}", e.reason));
            if start.is_some() {
                profiler::record(&format!("orchestrator:host:{kind}"), start);
            }
            result
        }
        .boxed_local()
    }

    fn terminal(&self, entry: Entry<'_>) {
        if !self.tui {
            terminal::send(output::render(entry, self.colors));
        }
    }

    fn task_process_started(
        &self,
        update: TaskPidUpdate,
    ) -> LocalBoxFuture<'_, anyhow::Result<()>> {
        self.task_io.pid(update.into()).boxed_local()
    }

    fn task_inputs(&self, info: TaskInputInfo) -> LocalBoxFuture<'_, anyhow::Result<()>> {
        self.task_io.inputs(info.into()).boxed_local()
    }

    fn task_outputs(&self, update: TaskOutputsUpdate) -> LocalBoxFuture<'_, anyhow::Result<()>> {
        self.task_io.outputs(update.into()).boxed_local()
    }

    fn summary_statuses<'a>(
        &'a self,
        statuses: &'a [StatusUpdate],
    ) -> LocalBoxFuture<'a, anyhow::Result<()>> {
        if let Some(summary) = &self.summary {
            for update in statuses {
                if let Some(status) = update.shown() {
                    summary.set(&update.task_id, status);
                }
            }
        }
        futures::future::ready(Ok(())).boxed_local()
    }
}
