//! project-graph/utils/project-configuration-utils.ts and
//! project-graph/utils/project-configuration/: merges what plugins'
//! `createNodes` return into project configurations and their source maps.

pub mod create_nodes;
pub mod merge;
pub mod name_substitution;
pub mod project_nodes;
pub mod source_maps;
pub mod target_defaults;
pub mod target_merging;
pub mod target_normalization;
pub mod utils;
pub mod value;

#[cfg(test)]
mod merge_tests;
