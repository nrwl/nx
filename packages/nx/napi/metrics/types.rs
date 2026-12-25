use std::collections::HashMap;

use nx_core::metrics::types as core;

/// Process metadata (static, doesn't change during process lifetime)
#[napi(object)]
pub struct ProcessMetadata {
    pub ppid: i32,
    pub name: String,
    pub command: String,
    pub exe_path: String,
    pub cwd: String,
    pub alias: Option<String>,
    pub group_id: String,
    pub is_root: bool,
}

impl From<core::ProcessMetadata> for ProcessMetadata {
    fn from(metadata: core::ProcessMetadata) -> Self {
        Self {
            ppid: metadata.ppid,
            name: metadata.name,
            command: metadata.command,
            exe_path: metadata.exe_path,
            cwd: metadata.cwd,
            alias: metadata.alias,
            group_id: metadata.group_id,
            is_root: metadata.is_root,
        }
    }
}

/// Process metrics (dynamic, changes every collection)
#[napi(object)]
pub struct ProcessMetrics {
    pub pid: i32,
    pub cpu: f64,
    pub memory: i64,
}

impl From<core::ProcessMetrics> for ProcessMetrics {
    fn from(metrics: core::ProcessMetrics) -> Self {
        Self {
            pid: metrics.pid,
            cpu: metrics.cpu,
            memory: metrics.memory,
        }
    }
}

/// Group type discriminator
#[napi(string_enum)]
pub enum GroupType {
    MainCLI,
    MainCliSubprocesses,
    Daemon,
    DaemonSubprocesses,
    Task,
    Batch,
}

impl From<core::GroupType> for GroupType {
    fn from(group_type: core::GroupType) -> Self {
        match group_type {
            core::GroupType::MainCLI => Self::MainCLI,
            core::GroupType::MainCliSubprocesses => Self::MainCliSubprocesses,
            core::GroupType::Daemon => Self::Daemon,
            core::GroupType::DaemonSubprocesses => Self::DaemonSubprocesses,
            core::GroupType::Task => Self::Task,
            core::GroupType::Batch => Self::Batch,
        }
    }
}

/// Group information - union of different process group types
/// Use group_type to discriminate which optional fields are present
#[napi(object)]
pub struct GroupInfo {
    /// Type discriminator: MainCLI, Daemon, Task, or Batch
    pub group_type: GroupType,
    /// Display name for the group
    pub display_name: String,
    /// Unique ID for this group
    pub id: String,
    /// Task IDs in this batch (present for Batch groups)
    pub task_ids: Option<Vec<String>>,
}

impl From<core::GroupInfo> for GroupInfo {
    fn from(info: core::GroupInfo) -> Self {
        Self {
            group_type: info.group_type.into(),
            display_name: info.display_name,
            id: info.id,
            task_ids: info.task_ids,
        }
    }
}

/// Combined metadata for groups and processes
#[napi(object)]
pub struct Metadata {
    /// Group-level metadata
    pub groups: HashMap<String, GroupInfo>,
    /// Process-level metadata (keyed by PID as string for NAPI compatibility)
    pub processes: HashMap<String, ProcessMetadata>,
}

impl From<core::Metadata> for Metadata {
    fn from(metadata: core::Metadata) -> Self {
        Self {
            groups: metadata
                .groups
                .into_iter()
                .map(|(id, info)| (id, info.into()))
                .collect(),
            processes: metadata
                .processes
                .into_iter()
                .map(|(pid, metadata)| (pid, metadata.into()))
                .collect(),
        }
    }
}

/// Metrics update sent every collection cycle
#[napi(object)]
pub struct MetricsUpdate {
    pub timestamp: i64,
    pub processes: Vec<ProcessMetrics>,
    pub metadata: Metadata,
}

impl From<core::MetricsUpdate> for MetricsUpdate {
    fn from(update: core::MetricsUpdate) -> Self {
        Self {
            timestamp: update.timestamp,
            processes: update.processes.into_iter().map(Into::into).collect(),
            metadata: update.metadata.into(),
        }
    }
}

/// System information (static system-level data)
#[napi(object)]
pub struct SystemInfo {
    pub cpu_cores: u32,
    pub total_memory: i64,
}

impl From<core::SystemInfo> for SystemInfo {
    fn from(info: core::SystemInfo) -> Self {
        Self {
            cpu_cores: info.cpu_cores,
            total_memory: info.total_memory,
        }
    }
}
