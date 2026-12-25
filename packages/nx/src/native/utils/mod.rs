mod find_matching_projects;
mod get_mod_time;
mod host;
#[cfg(not(target_arch = "wasm32"))]
pub mod host_watchdog;
pub mod json;
pub mod json_diff;
pub mod native_experiment;
mod normalize_trait;
pub mod owned_dir;
pub mod path;
pub mod socket_path;
pub mod time;

pub use find_matching_projects::*;
pub use get_mod_time::*;
#[cfg(target_arch = "wasm32")]
pub use host::{host_name, host_platform, process_is_alive, serve_commands_while};
pub use host::{os_temp_dir, process_id};
pub use normalize_trait::Normalize;

pub mod ai;
#[cfg_attr(not(target_arch = "wasm32"), path = "atomics/default.rs")]
#[cfg_attr(target_arch = "wasm32", path = "atomics/wasm.rs")]
pub mod atomics;
pub mod ci;
pub mod command;
pub mod file_lock;
pub mod git;
pub mod open_url;

pub use atomics::*;
