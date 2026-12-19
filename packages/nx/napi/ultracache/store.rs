use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use napi::bindgen_prelude::{External, JsObjectValue, Object};
use nx_core::db::connection::NxDbConnection;
use nx_core::ultracache::{StoreError, UltracacheConfigurationStore as CoreStore};

use super::UltracacheConfigurations;
use super::types::UltracacheConfigurationImportOptions;

fn to_js(error: StoreError) -> napi::Error<String> {
    napi::Error::new(error.status.to_string(), error.reason)
}

fn invalid_response(error: impl std::fmt::Display) -> napi::Error<String> {
    to_js(StoreError::invalid_response(error))
}

/// The workspace database's Ultracache configurations, pinned by commit and fetch time.
#[napi]
pub struct UltracacheConfigurationStore {
    inner: CoreStore,
}

#[napi]
impl UltracacheConfigurationStore {
    #[napi(constructor)]
    pub fn new(
        #[napi(ts_arg_type = "ExternalObject<NxDbConnection>")] db: &External<
            Arc<Mutex<NxDbConnection>>,
        >,
    ) -> napi::Result<Self, String> {
        Ok(Self {
            inner: CoreStore::new(db).map_err(to_js)?,
        })
    }

    /// Compatibility with consumers of the original native JSON importer.
    #[napi(js_name = "import")]
    pub fn import_set(
        &self,
        options: UltracacheConfigurationImportOptions,
    ) -> napi::Result<UltracacheConfigurations, String> {
        self.inner
            .import_set(options.into())
            .map(Into::into)
            .map_err(to_js)
    }

    /// Imports the older Cloud API one JS property at a time.
    #[napi]
    pub fn import_entries(
        &self,
        requested_commit: String,
        #[napi(
            ts_arg_type = "Readonly<Record<string, { commit: string; inputs: readonly string[]; includeUnstableFiles?: boolean }>>"
        )]
        configurations: Object<'_>,
    ) -> napi::Result<UltracacheConfigurations, String> {
        let mut entries = Vec::new();
        for id in Object::keys(&configurations).map_err(invalid_response)? {
            if !configurations
                .has_own_property(&id)
                .map_err(invalid_response)?
            {
                continue;
            }
            let entry = configurations
                .get::<Object>(&id)
                .map_err(invalid_response)?
                .ok_or_else(|| invalid_response("missing task configuration"))?;
            entry
                .get::<String>("commit")
                .map_err(invalid_response)?
                .ok_or_else(|| invalid_response("missing commit"))?;
            let inputs = entry
                .get::<Vec<String>>("inputs")
                .map_err(invalid_response)?
                .ok_or_else(|| invalid_response("missing inputs"))?;
            let include_unstable_files = entry
                .get::<Option<bool>>("includeUnstableFiles")
                .map_err(invalid_response)?
                .flatten();
            entries.push((id, inputs, include_unstable_files));
        }
        self.inner
            .import_entries(requested_commit, entries)
            .map(Into::into)
            .map_err(to_js)
    }

    /// Verifies and imports the immutable manifest and its referenced objects,
    /// unless `get` already returns the set this manifest stored.
    #[napi]
    pub fn import_files(
        &self,
        requested_commit: String,
        manifest_path: PathBuf,
        files_directory: PathBuf,
    ) -> napi::Result<UltracacheConfigurations, String> {
        self.inner
            .import_files(requested_commit, manifest_path, files_directory)
            .map(Into::into)
            .map_err(to_js)
    }

    /// The newest stored set for this commit, reading only its summary. A set
    /// in the second half of its retention is not returned, so a run that
    /// starts from this has the other half before a publish deletes its set.
    #[napi]
    pub fn get(&self, commit: String) -> Option<UltracacheConfigurations> {
        self.inner.get(commit).map(Into::into)
    }

    /// The exact version handed to the worker by its coordinator.
    #[napi]
    pub fn get_version(&self, commit: String, fetched_at: i64) -> Option<UltracacheConfigurations> {
        self.inner.get_version(commit, fetched_at).map(Into::into)
    }
}
