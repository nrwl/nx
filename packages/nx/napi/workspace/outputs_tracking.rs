use nx_core::workspace::outputs_tracking as core;

#[napi(object)]
pub struct TaskOutputs {
    pub outputs: Vec<String>,
    pub hash: String,
    /// Every output file the cache just wrote or restored, which it passes
    /// only when that is all of them. Recorded as given, without reading the
    /// disk.
    pub files: Option<Vec<OutputFile>>,
}

/// A workspace-relative file with the stamp it was left with.
#[napi(object)]
pub struct OutputFile {
    pub path: String,
    /// `<mtime nanos>:<size>`, a string because the nanoseconds do not fit a
    /// JavaScript number.
    pub stamp: String,
}

impl From<TaskOutputs> for core::TaskOutputs {
    fn from(outputs: TaskOutputs) -> Self {
        Self {
            outputs: outputs.outputs,
            hash: outputs.hash,
            files: outputs
                .files
                .map(|files| files.into_iter().map(Into::into).collect()),
        }
    }
}

impl From<OutputFile> for core::OutputFile {
    fn from(file: OutputFile) -> Self {
        Self {
            path: file.path,
            stamp: file.stamp,
        }
    }
}

impl From<core::OutputFile> for OutputFile {
    fn from(file: core::OutputFile) -> Self {
        Self {
            path: file.path,
            stamp: file.stamp,
        }
    }
}
