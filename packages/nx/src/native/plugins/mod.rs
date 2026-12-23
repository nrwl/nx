mod js;
mod plugin_cache;

#[cfg(not(target_arch = "wasm32"))]
pub mod graph_capabilities;
