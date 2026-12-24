use serde::{Deserialize, Serialize};

#[derive(Serialize, Deserialize, Debug, Clone, Copy, PartialEq, Eq, Hash)]
#[serde(rename_all = "kebab-case")]
pub enum TaskStatus {
    Success,
    Failure,
    Skipped,
    Stopped,
    LocalCache,
    LocalCacheKeptExisting,
    RemoteCache,
}

impl TaskStatus {
    /// As JS names it
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Success => "success",
            Self::Failure => "failure",
            Self::Skipped => "skipped",
            Self::Stopped => "stopped",
            Self::LocalCache => "local-cache",
            Self::LocalCacheKeptExisting => "local-cache-kept-existing",
            Self::RemoteCache => "remote-cache",
        }
    }

    pub fn is_cache_hit(self) -> bool {
        matches!(
            self,
            Self::LocalCache | Self::LocalCacheKeptExisting | Self::RemoteCache
        )
    }

    /// The exit code `completeTasks` reports for a status
    pub fn code(self) -> i32 {
        if self == Self::Success || self.is_cache_hit() {
            0
        } else {
            1
        }
    }

    pub fn is_failure_like(self) -> bool {
        matches!(self, Self::Failure | Self::Skipped | Self::Stopped)
    }
}
