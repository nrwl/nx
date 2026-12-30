use std::collections::HashMap;
use std::sync::Arc;

use nx_core::workspace::ignored_index::IgnoredIndexReader;
use nx_core::workspace::types::ProjectFiles;

use crate::types::FileData;
use crate::workspace::types::NxWorkspaceFilesExternals;

pub mod context;
pub mod errors;
pub mod ignored_index;
pub mod outputs_tracking;
pub mod shebang;
pub mod types;

#[napi]
// should only be used in tests to transfer the file map from the JS world to the Rust world
pub fn __test_only_transfer_file_map(
    project_files: HashMap<String, Vec<FileData>>,
    non_project_files: Vec<FileData>,
) -> NxWorkspaceFilesExternals {
    let project_files: ProjectFiles = project_files
        .into_iter()
        .map(|(project, files)| (project, files.into_iter().map(Into::into).collect()))
        .collect();
    let non_project_files: Vec<nx_core::types::FileData> =
        non_project_files.into_iter().map(Into::into).collect();
    let all_workspace_files = project_files
        .values()
        .flat_map(|files| files.clone())
        .chain(non_project_files.clone())
        .collect::<Vec<_>>();
    nx_core::workspace::types::NxWorkspaceFilesExternals {
        project_files: Arc::new(project_files),
        global_files: Arc::new(non_project_files),
        all_workspace_files: Arc::new(all_workspace_files),
        ignored_index: Arc::new(IgnoredIndexReader::unwatched()),
    }
    .into()
}
