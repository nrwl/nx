use nx_core::affected::tasks as core;

/// How git saw a changed file between the two ends of the diff.
#[napi(string_enum = "lowercase")]
pub enum ChangedFileStatus {
    Added,
    Modified,
    Deleted,
}

/// Where a changed file's two versions are read: `base` from git, `head` from
/// git or, unset, the working tree.
#[napi(object)]
pub struct FileRevisions {
    pub base: String,
    pub head: Option<String>,
}

impl From<ChangedFileStatus> for core::ChangedFileStatus {
    fn from(status: ChangedFileStatus) -> Self {
        match status {
            ChangedFileStatus::Added => Self::Added,
            ChangedFileStatus::Modified => Self::Modified,
            ChangedFileStatus::Deleted => Self::Deleted,
        }
    }
}

impl From<FileRevisions> for core::FileRevisions {
    fn from(revisions: FileRevisions) -> Self {
        Self {
            base: revisions.base,
            head: revisions.head,
        }
    }
}
