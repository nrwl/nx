#![deny(clippy::disallowed_types)]
#![deny(clippy::disallowed_methods)]
pub mod affected;
pub mod cache;
pub mod glob;
pub mod hasher;
pub mod ide;
pub mod logger;
mod machine_id;
pub mod metadata;
pub mod plugins;
pub mod profiler;
pub mod project_graph;
pub mod tasks;
#[cfg(test)]
pub(crate) mod test_utils;
pub mod types;
pub mod ultracache;
pub mod utils;
pub mod walker;
pub mod workspace;

pub mod config;
#[cfg(not(target_arch = "wasm32"))]
pub mod daemon;
pub mod daemon_environment;
#[cfg(not(target_arch = "wasm32"))]
pub mod db;
#[cfg(not(target_arch = "wasm32"))]
pub mod ipc;
#[cfg(not(target_arch = "wasm32"))]
pub mod metrics;
#[cfg(not(target_arch = "wasm32"))]
pub mod pseudo_terminal;
#[cfg(not(target_arch = "wasm32"))]
pub mod telemetry;
#[cfg(not(target_arch = "wasm32"))]
pub mod tui;
#[cfg(not(target_arch = "wasm32"))]
pub mod watch;
pub mod worktree;
