mod js;
pub mod recording;

#[cfg(not(target_arch = "wasm32"))]
pub mod graph_capabilities;

#[cfg(not(target_arch = "wasm32"))]
pub mod isolation;

pub mod public_api;
