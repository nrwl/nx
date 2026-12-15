use std::path::PathBuf;

use nx_core::hasher;

#[napi]
pub fn hash_array(input: Vec<Option<String>>) -> String {
    hasher::hash_array(input)
}

#[napi]
pub fn hash_file(file: PathBuf) -> Option<String> {
    hasher::hash_file(file)
}
