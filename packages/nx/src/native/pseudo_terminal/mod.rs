#[cfg_attr(windows, path = "command/windows.rs")]
#[cfg_attr(not(windows), path = "command/unix.rs")]
mod os;

#[allow(clippy::module_inception)]
pub mod pseudo_terminal;

pub mod child_process;

pub mod process_killer;

pub mod strip_queries;

pub mod utf8_carry;
