use serde::{Deserialize, Serialize};

/// What was resolved for a commit; stored beside its entries.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UltracacheConfigurationResolution {
    pub requested_commit: String,
    pub fetched_at: i64,
    pub tasks: u32,
}

/// The Ultracache configurations the Nx Cloud client read for HEAD.
pub struct UltracacheConfigurationImportOptions {
    pub requested_commit: String,
    /// `Record<taskId, { commit, inputs, outputs, includeUnstableFiles? }>` as JSON.
    pub configurations_json: String,
    pub hash_folder_state: Option<bool>,
}
