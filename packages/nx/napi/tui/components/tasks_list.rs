use nx_core::tui::components::tasks_list::TaskStatus as CoreTaskStatus;

#[napi]
pub enum TaskStatus {
    Success,
    Failure,
    Skipped,
    LocalCacheKeptExisting,
    LocalCache,
    RemoteCache,
    NotStarted,
    InProgress,
    Shared,
    Stopped,
}

impl From<TaskStatus> for CoreTaskStatus {
    fn from(status: TaskStatus) -> Self {
        match status {
            TaskStatus::Success => Self::Success,
            TaskStatus::Failure => Self::Failure,
            TaskStatus::Skipped => Self::Skipped,
            TaskStatus::LocalCacheKeptExisting => Self::LocalCacheKeptExisting,
            TaskStatus::LocalCache => Self::LocalCache,
            TaskStatus::RemoteCache => Self::RemoteCache,
            TaskStatus::NotStarted => Self::NotStarted,
            TaskStatus::InProgress => Self::InProgress,
            TaskStatus::Shared => Self::Shared,
            TaskStatus::Stopped => Self::Stopped,
        }
    }
}

impl From<CoreTaskStatus> for TaskStatus {
    fn from(status: CoreTaskStatus) -> Self {
        match status {
            CoreTaskStatus::Success => Self::Success,
            CoreTaskStatus::Failure => Self::Failure,
            CoreTaskStatus::Skipped => Self::Skipped,
            CoreTaskStatus::LocalCacheKeptExisting => Self::LocalCacheKeptExisting,
            CoreTaskStatus::LocalCache => Self::LocalCache,
            CoreTaskStatus::RemoteCache => Self::RemoteCache,
            CoreTaskStatus::NotStarted => Self::NotStarted,
            CoreTaskStatus::InProgress => Self::InProgress,
            CoreTaskStatus::Shared => Self::Shared,
            CoreTaskStatus::Stopped => Self::Stopped,
        }
    }
}

#[napi]
pub fn parse_task_status(string_status: String) -> napi::Result<TaskStatus> {
    string_status
        .as_str()
        .parse::<CoreTaskStatus>()
        .map(TaskStatus::from)
        .map_err(napi::Error::from_reason)
}
