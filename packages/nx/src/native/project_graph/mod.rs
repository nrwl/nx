#[cfg(not(target_arch = "wasm32"))]
pub mod assemble;
#[cfg(not(target_arch = "wasm32"))]
pub mod configuration;
#[cfg(not(target_arch = "wasm32"))]
pub mod core_plugins;
#[cfg(not(target_arch = "wasm32"))]
pub mod engine;
#[cfg(not(target_arch = "wasm32"))]
pub mod file_map;
#[cfg(not(target_arch = "wasm32"))]
mod graph;
pub mod hashing;
pub mod transfer_project_graph;
pub mod utils;

#[cfg(not(target_arch = "wasm32"))]
pub use graph::*;
