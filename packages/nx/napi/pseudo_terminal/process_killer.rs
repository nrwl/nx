use napi::Either;
use nx_core::pseudo_terminal::process_killer::{self, ProcessSignal};

pub(crate) fn to_process_signal(signal: Either<String, i32>) -> ProcessSignal {
    match signal {
        Either::A(name) => ProcessSignal::Name(name),
        Either::B(number) => ProcessSignal::Number(number),
    }
}

/// Kill a process and all its descendants (fire-and-forget).
///
/// Sends the requested signal but does NOT wait for processes to exit.
/// Use `killProcessTreeGraceful` when cleanup handlers must run.
#[napi(ts_args_type = "rootPid: number, signal?: string | number | undefined | null")]
pub fn kill_process_tree(root_pid: i32, signal: Option<Either<String, i32>>) {
    process_killer::kill_process_tree(root_pid, signal.map(to_process_signal));
}

/// Kill a process tree gracefully: signal → wait → SIGKILL.
///
/// Signals leaf processes first, waits for them to exit, then signals
/// their parents (now leaves). Repeats until the tree is empty or the
/// grace period expires, then force-kills survivors.
#[napi(
    ts_args_type = "rootPid: number, signal?: string | number | undefined | null, gracePeriodMs?: number | undefined | null"
)]
pub async fn kill_process_tree_graceful(
    root_pid: i32,
    signal: Option<Either<String, i32>>,
    grace_period_ms: Option<u32>,
) {
    process_killer::kill_process_tree_graceful(
        root_pid,
        signal.map(to_process_signal),
        grace_period_ms,
    )
    .await
}
