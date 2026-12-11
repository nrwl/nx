//! Rust mirrors of the config, graph and plugin types in `packages/nx/src`,
//! for the daemon client and the plugin host. Every declared field is typed;
//! open shapes keep undeclared keys in a `rest` bag. They convert to and from
//! JS through `ipc::js::Js<T>` and cross sockets through serde.

pub mod graph;
pub mod nx_json;
pub mod plugins;
pub mod project;

#[cfg(test)]
mod tests;
