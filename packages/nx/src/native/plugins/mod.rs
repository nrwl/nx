pub mod js;

#[cfg(not(target_arch = "wasm32"))]
pub mod graph_capabilities;

#[cfg(not(target_arch = "wasm32"))]
pub mod isolation;

#[cfg(not(target_arch = "wasm32"))]
pub mod public_api;
