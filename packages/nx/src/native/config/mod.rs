pub(crate) mod dir;

#[cfg(not(target_arch = "wasm32"))]
pub mod nx_json;
#[cfg(not(target_arch = "wasm32"))]
pub mod project;
#[cfg(all(test, not(target_arch = "wasm32")))]
mod tests;
