#[cfg(not(target_arch = "wasm32"))]
mod dependency;
#[cfg(not(target_arch = "wasm32"))]
mod external_node;
#[cfg(not(target_arch = "wasm32"))]
pub mod file_map;
pub mod hashing;
#[cfg(not(target_arch = "wasm32"))]
#[allow(clippy::module_inception)]
mod project_graph;
#[cfg(not(target_arch = "wasm32"))]
mod project_node;
pub mod transfer_project_graph;
pub mod utils;

#[cfg(not(target_arch = "wasm32"))]
pub use dependency::*;
#[cfg(not(target_arch = "wasm32"))]
pub use external_node::*;
#[cfg(not(target_arch = "wasm32"))]
pub use project_graph::*;
#[cfg(not(target_arch = "wasm32"))]
pub use project_node::*;
