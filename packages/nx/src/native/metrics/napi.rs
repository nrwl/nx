//! The process metrics collector's JS API

use anyhow::Result;
use napi::threadsafe_function::ThreadsafeFunction;
use napi_derive::napi;

use super::collector::process_metrics;
use super::types::{MetricsUpdate, SystemInfo};

/// Idempotent
#[napi]
pub fn start_process_metrics_collection() -> Result<()> {
    process_metrics().start_collection()
}

/// Returns false if collection was not running
#[napi]
pub fn stop_process_metrics_collection() -> Result<bool> {
    process_metrics().stop_collection()
}

#[napi(ts_args_type = "callback: (err: Error | null, event: MetricsUpdate) => void")]
pub fn subscribe_to_process_metrics(callback: ThreadsafeFunction<MetricsUpdate>) -> Result<()> {
    process_metrics().subscribe(callback)
}

/// CPU cores and total memory, as the collector sees them
#[napi]
pub fn get_process_metrics_system_info() -> SystemInfo {
    process_metrics().get_system_info()
}

/// A subprocess of the CLI, such as a plugin worker
#[napi]
pub fn register_main_cli_subprocess(pid: i32, alias: Option<String>) {
    process_metrics().register_main_cli_subprocess(pid, alias);
}

#[napi]
pub fn register_daemon_process(pid: i32) {
    process_metrics().register_daemon_process(pid);
}

/// Creates the task if it is new
#[napi]
pub fn register_task_process(task_id: String, pid: i32) {
    process_metrics().register_task_process(task_id, pid);
}

/// A batch whose tasks share one worker
#[napi]
pub fn register_batch(batch_id: String, task_ids: Vec<String>, pid: i32) {
    process_metrics().register_batch(batch_id, task_ids, pid);
}
