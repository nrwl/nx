use crate::types::FileData;
use crate::workspace::ignored_index::IgnoredIndexReader;
use std::collections::HashMap;
use std::sync::Arc;

#[derive(Debug, Eq, PartialEq)]
pub enum FileLocation {
    Global,
    Project(String),
}

pub type ProjectFiles = HashMap<String, Vec<FileData>>;

#[derive(Default)]
pub struct NxWorkspaceFiles {
    pub project_file_map: ProjectFiles,
    pub global_files: Vec<FileData>,
    pub external_references: Option<NxWorkspaceFilesExternals>,
}

pub struct NxWorkspaceFilesExternals {
    pub project_files: Arc<ProjectFiles>,
    pub global_files: Arc<Vec<FileData>>,
    pub all_workspace_files: Arc<Vec<FileData>>,
    pub ignored_index: Arc<IgnoredIndexReader>,
}

pub struct UpdatedWorkspaceFiles {
    pub file_map: FileMap,
    pub external_references: NxWorkspaceFilesExternals,
}

pub struct FileMap {
    pub project_file_map: ProjectFiles,
    pub non_project_files: Vec<FileData>,
}
