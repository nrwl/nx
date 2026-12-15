/// The target of the orchestrator's own logs
pub const LOG_TARGET: &str = module_path!();

mod batch;
mod continuous;
pub mod core;
pub mod graph;
pub mod hashing;
pub mod host;
mod launcher;
pub mod life_cycles;
mod napi;
pub mod output;
mod process;
pub mod ready_when;
pub mod schedule;
mod task_reads;
