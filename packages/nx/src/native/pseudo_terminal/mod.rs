#[cfg(not(target_arch = "wasm32"))]
#[cfg_attr(windows, path = "command/windows.rs")]
#[cfg_attr(not(windows), path = "command/unix.rs")]
mod os;

#[cfg(not(target_arch = "wasm32"))]
#[allow(clippy::module_inception)]
pub mod pseudo_terminal;

#[cfg(not(target_arch = "wasm32"))]
pub mod child_process;

#[cfg(not(target_arch = "wasm32"))]
#[cfg_attr(target_os = "macos", path = "mac.rs")]
#[cfg_attr(not(target_os = "macos"), path = "non_mac.rs")]
pub mod rust_pseudo_terminal;

#[cfg(not(target_arch = "wasm32"))]
pub mod process_killer;

#[cfg(unix)]
mod posix_spawn_tty;

pub mod strip_queries;

#[cfg(not(target_arch = "wasm32"))]
pub mod utf8_carry;
