use std::collections::HashMap;

use nx_core::tasks::hashing::ultracache_eligibility as core;

use crate::tasks::types::{TaskGraph, TaskUltracacheSettings};
use crate::ultracache::{UltracacheConfigurationResolution, UltracacheConfigurations};

/// What JS knows about a run's tasks that the eligibility walk needs.
#[napi(object)]
pub struct UltracacheEligibilityOptions {
    /// Tasks whose executor ships a custom hasher.
    pub custom_hasher_task_ids: Option<Vec<String>>,
    pub continuous_task_ids: Option<Vec<String>>,
}

impl From<UltracacheEligibilityOptions> for core::UltracacheEligibilityOptions {
    fn from(options: UltracacheEligibilityOptions) -> Self {
        Self {
            custom_hasher_task_ids: options.custom_hasher_task_ids,
            continuous_task_ids: options.continuous_task_ids,
        }
    }
}

/// Why a task (or the whole run) hashes natively; `reason` is rendered by the
/// run summary.
#[napi(object)]
pub struct UltracacheDiagnostic {
    pub reason: String,
    pub task_id: Option<String>,
    pub glob: Option<String>,
    pub message: Option<String>,
}

impl From<core::UltracacheDiagnostic> for UltracacheDiagnostic {
    fn from(diagnostic: core::UltracacheDiagnostic) -> Self {
        Self {
            reason: diagnostic.reason,
            task_id: diagnostic.task_id,
            glob: diagnostic.glob,
            message: diagnostic.message,
        }
    }
}

#[napi(object)]
pub struct UltracacheReport {
    /// Task ids hashed from their Ultracache configuration.
    pub used: Vec<String>,
    pub diagnostics: Vec<UltracacheDiagnostic>,
    pub resolution: UltracacheConfigurationResolution,
}

impl From<core::UltracacheReport> for UltracacheReport {
    fn from(report: core::UltracacheReport) -> Self {
        Self {
            used: report.used,
            diagnostics: report.diagnostics.into_iter().map(Into::into).collect(),
            resolution: report.resolution.into(),
        }
    }
}

/// The eligibility report, for the run summary and the skipped task report.
#[napi]
pub fn get_ultracache_report(
    configurations: &UltracacheConfigurations,
    #[napi(ts_arg_type = "Record<string, TaskUltracacheSettings | null>")] tasks: HashMap<
        String,
        Option<TaskUltracacheSettings>,
    >,
    options: Option<UltracacheEligibilityOptions>,
) -> UltracacheReport {
    core::get_ultracache_report(
        &configurations.inner,
        tasks
            .into_iter()
            .map(|(id, ultracache)| (id, ultracache.map(Into::into)))
            .collect(),
        options.map(Into::into),
    )
    .into()
}

/// Tasks hashing unstable files whose Ultracache configuration read another
/// task's outputs: they hash after their producers ran, because those files
/// only exist then. Any other task hashes its tracked reads alone. Needs
/// no project graph, so the client can call it before the first hashing wave
/// on the daemon path.
/// Opted-out and custom-hasher tasks are not excluded: deferring a task that
/// ends up hashed natively only delays its hash, it never changes it.
#[napi]
pub fn get_ultracache_deferred_task_ids(
    configurations: &UltracacheConfigurations,
    task_graph: TaskGraph,
) -> Vec<String> {
    core::get_ultracache_deferred_task_ids(&configurations.inner, task_graph.into())
}
