use nx_core::ultracache as core;

/// What was resolved for a commit; stored beside its entries.
#[napi(object)]
pub struct UltracacheConfigurationResolution {
    pub requested_commit: String,
    pub fetched_at: i64,
    pub tasks: u32,
}

impl From<core::UltracacheConfigurationResolution> for UltracacheConfigurationResolution {
    fn from(resolution: core::UltracacheConfigurationResolution) -> Self {
        Self {
            requested_commit: resolution.requested_commit,
            fetched_at: resolution.fetched_at,
            tasks: resolution.tasks,
        }
    }
}

/// The Ultracache configurations the Nx Cloud client read for HEAD, as JS hands them over.
#[napi(object)]
pub struct UltracacheConfigurationImportOptions {
    pub requested_commit: String,
    /// `Record<taskId, { commit, inputs, outputs, includeUnstableFiles? }>` as JSON.
    pub configurations_json: String,
    /// Hash the folder state of each task's project beside its configuration, as a
    /// manifest's `hashFolderState` does. Defaults to `false`.
    pub hash_folder_state: Option<bool>,
}

impl From<UltracacheConfigurationImportOptions> for core::UltracacheConfigurationImportOptions {
    fn from(options: UltracacheConfigurationImportOptions) -> Self {
        Self {
            requested_commit: options.requested_commit,
            configurations_json: options.configurations_json,
            hash_folder_state: options.hash_folder_state,
        }
    }
}
