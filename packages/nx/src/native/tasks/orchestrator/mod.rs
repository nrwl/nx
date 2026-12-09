/// The target of the orchestrator's own logs
pub const LOG_TARGET: &str = module_path!();

pub mod core;
pub mod graph;
pub mod hashing;
pub mod host;
pub mod life_cycles;
mod napi;
pub mod output;
pub mod ready_when;
pub mod schedule;
#[cfg(all(test, not(windows)))]
mod terminal_corpus;
pub mod terminal_dynamic;
pub mod terminal_output;
pub mod terminal_tui_summary;
mod tokens;
