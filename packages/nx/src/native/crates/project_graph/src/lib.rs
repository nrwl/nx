//! The project graph and the `nx.json` and project configuration it is built from.

#![deny(clippy::disallowed_methods)]

pub mod config;
mod dependency;
mod external_node;
pub mod file_map;
mod project_graph;
mod project_node;
pub mod value;

pub use dependency::*;
pub use external_node::*;
pub use project_graph::*;
pub use project_node::*;
