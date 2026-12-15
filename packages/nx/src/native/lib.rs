#![deny(clippy::disallowed_types)]
#![deny(clippy::disallowed_methods)]
// add all the napi macros globally
#[macro_use]
extern crate napi_derive;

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

// Provide stub implementations of napi C API symbols required by napi-rs v3's
// Error::drop (which uses napi_ref internally). These symbols are normally
// provided by Node.js at runtime, but aren't available in standalone test binaries.
#[cfg(test)]
mod napi_test_stubs {
    use std::ffi::c_void;

    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn napi_delete_reference(_env: *mut c_void, _ref: *mut c_void) -> i32 {
        0 // napi_ok
    }

    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn napi_reference_unref(
        _env: *mut c_void,
        _ref: *mut c_void,
        _result: *mut u32,
    ) -> i32 {
        0 // napi_ok
    }
}
