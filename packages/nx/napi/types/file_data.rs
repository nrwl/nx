use nx_core::types as core;

#[napi(object)]
pub struct FileData {
    pub file: String,
    pub hash: String,
}

impl From<core::FileData> for FileData {
    fn from(data: core::FileData) -> Self {
        Self {
            file: data.file,
            hash: data.hash,
        }
    }
}

impl From<FileData> for core::FileData {
    fn from(data: FileData) -> Self {
        Self {
            file: data.file,
            hash: data.hash,
        }
    }
}
