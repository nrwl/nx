use std::sync::Arc;

use napi::bindgen_prelude::*;

use crate::native::types::FileData;
use crate::native::workspace::ignored_index::IgnoredIndexReader;
use crate::native::workspace::types::{self, ProjectFiles};

#[napi(object, object_from_js = false)]
pub struct NxWorkspaceFiles {
    #[napi(ts_type = "Record<string, Array<FileData>>")]
    pub project_file_map: ProjectFiles,
    pub global_files: Vec<FileData>,
    pub external_references: Option<NxWorkspaceFilesExternals>,
}

impl From<types::NxWorkspaceFiles> for NxWorkspaceFiles {
    fn from(files: types::NxWorkspaceFiles) -> Self {
        Self {
            project_file_map: files.project_file_map,
            global_files: files.global_files,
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
    pub global_files: External<Arc<Vec<FileData>>>,
    pub all_workspace_files: External<Arc<Vec<FileData>>>,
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
                project_file_map: updated.file_map.project_file_map,
                non_project_files: updated.file_map.non_project_files,
            },
            external_references: updated.external_references.into(),
        }
    }
}

#[napi(object)]
pub struct FileMap {
    #[napi(ts_type = "Record<string, Array<FileData>>")]
    pub project_file_map: ProjectFiles,
    pub non_project_files: Vec<FileData>,
}
