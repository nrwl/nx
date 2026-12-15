use std::collections::HashMap;
use std::sync::Arc;

use napi::bindgen_prelude::*;

use nx_core::workspace::ignored_index::IgnoredIndexReader;
use nx_core::workspace::types::{self, ProjectFiles};

use crate::types::FileData;

#[napi(object, object_from_js = false)]
pub struct NxWorkspaceFiles {
    #[napi(ts_type = "Record<string, Array<FileData>>")]
    pub project_file_map: HashMap<String, Vec<FileData>>,
    pub global_files: Vec<FileData>,
    pub external_references: Option<NxWorkspaceFilesExternals>,
}

impl From<types::NxWorkspaceFiles> for NxWorkspaceFiles {
    fn from(files: types::NxWorkspaceFiles) -> Self {
        Self {
            project_file_map: project_file_map(files.project_file_map),
            global_files: file_data(files.global_files),
            external_references: files.external_references.map(Into::into),
        }
    }
}

/// Return-only struct (Rust → JS). `object_from_js = false` skips generating
/// `FromNapiValue` since `External<T>` only supports `FromNapiRef` in napi v3.
#[napi(object, object_from_js = false)]
pub struct NxWorkspaceFilesExternals {
    #[napi(ts_type = "ExternalObject<Record<string, Array<FileData>>>")]
    pub project_files: External<Arc<ProjectFiles>>,
    pub global_files: External<Arc<Vec<nx_core::types::FileData>>>,
    pub all_workspace_files: External<Arc<Vec<nx_core::types::FileData>>>,
    #[napi(ts_type = "ExternalObject<IgnoredIndexReader>")]
    pub ignored_index: External<Arc<IgnoredIndexReader>>,
}

impl From<types::NxWorkspaceFilesExternals> for NxWorkspaceFilesExternals {
    fn from(externals: types::NxWorkspaceFilesExternals) -> Self {
        Self {
            project_files: External::new(externals.project_files),
            global_files: External::new(externals.global_files),
            all_workspace_files: External::new(externals.all_workspace_files),
            ignored_index: External::new(externals.ignored_index),
        }
    }
}

#[napi(object, object_from_js = false)]
pub struct UpdatedWorkspaceFiles {
    pub file_map: FileMap,
    pub external_references: NxWorkspaceFilesExternals,
}

impl From<types::UpdatedWorkspaceFiles> for UpdatedWorkspaceFiles {
    fn from(updated: types::UpdatedWorkspaceFiles) -> Self {
        Self {
            file_map: FileMap {
                project_file_map: project_file_map(updated.file_map.project_file_map),
                non_project_files: file_data(updated.file_map.non_project_files),
            },
            external_references: updated.external_references.into(),
        }
    }
}

#[napi(object)]
pub struct FileMap {
    #[napi(ts_type = "Record<string, Array<FileData>>")]
    pub project_file_map: HashMap<String, Vec<FileData>>,
    pub non_project_files: Vec<FileData>,
}

fn file_data(files: Vec<nx_core::types::FileData>) -> Vec<FileData> {
    files.into_iter().map(Into::into).collect()
}

fn project_file_map(files: ProjectFiles) -> HashMap<String, Vec<FileData>> {
    files
        .into_iter()
        .map(|(project, files)| (project, file_data(files)))
        .collect()
}
