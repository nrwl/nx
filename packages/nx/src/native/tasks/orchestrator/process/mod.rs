//! The processes tasks run in

#[cfg(windows)]
mod create_process;
pub(super) mod node_fork;
#[cfg(windows)]
pub(super) mod pipe_security;
#[cfg(unix)]
pub(super) mod plain_child;
#[cfg(windows)]
#[path = "plain_child_windows.rs"]
pub(super) mod plain_child;
pub(super) mod plan_commands;
pub(super) mod run_commands;
#[cfg(any(windows, test))]
mod windows_args;
