use nx_core::tasks::life_cycles as core;

/// What JS knows of the run's environment, which the summary reads
#[napi(object)]
pub struct PerformanceEnv {
    /// The `hash*` measures JS made, as absolute `[start, end]` epoch ms
    pub hash_windows: Vec<Vec<f64>>,
    pub skip_nx_cache: bool,
    pub remote_cache_enabled: bool,
    pub cloud_opted_out: bool,
    pub is_ci: bool,
    pub distributing: bool,
    pub cores: f64,
}

impl From<PerformanceEnv> for core::PerformanceEnv {
    fn from(env: PerformanceEnv) -> Self {
        Self {
            hash_windows: env.hash_windows,
            skip_nx_cache: env.skip_nx_cache,
            remote_cache_enabled: env.remote_cache_enabled,
            cloud_opted_out: env.cloud_opted_out,
            is_ci: env.is_ci,
            distributing: env.distributing,
            cores: env.cores,
        }
    }
}

#[napi(object)]
pub struct TaskDurationRow {
    pub id: String,
    pub duration: f64,
}

impl From<core::TaskDurationRow> for TaskDurationRow {
    fn from(row: core::TaskDurationRow) -> Self {
        Self {
            id: row.id,
            duration: row.duration,
        }
    }
}

/// JS's `PerformanceSummary`, from `performance-analysis.ts`
#[napi(object)]
pub struct PerformanceSummary {
    pub run_duration: f64,
    pub critical_path_duration: f64,
    pub critical_path_task_count: u32,
    pub critical_path_top: Vec<TaskDurationRow>,
    pub failed_tasks: Vec<String>,
    pub overhead: f64,
    pub recoverable_by_parallel: f64,
    pub recoverable_by_machines: f64,
    pub coordinator_overhead: f64,
    pub parallel: f64,
    pub cores: f64,
    #[napi(js_name = "isCI")]
    pub is_ci: bool,
    pub can_distribute: bool,
    pub distributing: bool,
    pub coordinator_dominated: bool,
    pub cache_hits: u32,
    pub cacheable_count: u32,
    pub cache_skipped: bool,
    pub remote_cache_enabled: bool,
    pub cloud_opted_out: bool,
}

impl From<core::PerformanceSummary> for PerformanceSummary {
    fn from(summary: core::PerformanceSummary) -> Self {
        Self {
            run_duration: summary.run_duration,
            critical_path_duration: summary.critical_path_duration,
            critical_path_task_count: summary.critical_path_task_count,
            critical_path_top: summary
                .critical_path_top
                .into_iter()
                .map(Into::into)
                .collect(),
            failed_tasks: summary.failed_tasks,
            overhead: summary.overhead,
            recoverable_by_parallel: summary.recoverable_by_parallel,
            recoverable_by_machines: summary.recoverable_by_machines,
            coordinator_overhead: summary.coordinator_overhead,
            parallel: summary.parallel,
            cores: summary.cores,
            is_ci: summary.is_ci,
            can_distribute: summary.can_distribute,
            distributing: summary.distributing,
            coordinator_dominated: summary.coordinator_dominated,
            cache_hits: summary.cache_hits,
            cacheable_count: summary.cacheable_count,
            cache_skipped: summary.cache_skipped,
            remote_cache_enabled: summary.remote_cache_enabled,
            cloud_opted_out: summary.cloud_opted_out,
        }
    }
}

/// Text for JS to write, in order
#[napi(object)]
pub struct LifeCycleWrite {
    pub text: String,
    pub stderr: bool,
}

impl From<core::LifeCycleWrite> for LifeCycleWrite {
    fn from(write: core::LifeCycleWrite) -> Self {
        Self {
            text: write.text,
            stderr: write.stderr,
        }
    }
}

/// What `TaskTelemetryLifeCycle` counts, for JS's `task-execution` measure
#[napi(object)]
pub struct TaskCounts {
    pub task_count: u32,
    pub cached_task_count: u32,
    pub project_count: u32,
    /// Milliseconds from telemetry's turn to `endCommand`'s return, on a
    /// monotonic clock: `task-execution` ends at the turn
    pub since_turn: f64,
}

impl From<core::TaskCounts> for TaskCounts {
    fn from(counts: core::TaskCounts) -> Self {
        Self {
            task_count: counts.task_count,
            cached_task_count: counts.cached_task_count,
            project_count: counts.project_count,
            since_turn: counts.since_turn,
        }
    }
}

/// What the life cycles' `endCommand` wrote and found
#[napi(object)]
pub struct CommandEnd {
    pub writes: Vec<LifeCycleWrite>,
    /// Set once the telemetry life cycle's turn comes
    pub telemetry: Option<TaskCounts>,
    /// The flaky tasks' targets, once the history's turn comes
    pub flaky_tasks: Option<Vec<String>>,
}

impl From<core::CommandEnd> for CommandEnd {
    fn from(end: core::CommandEnd) -> Self {
        Self {
            writes: end.writes.into_iter().map(Into::into).collect(),
            telemetry: end.telemetry.map(Into::into),
            flaky_tasks: end.flaky_tasks,
        }
    }
}

#[napi(object)]
pub struct LifeCyclesOptions {
    /// The command `run.json` records
    pub command: String,
}

impl From<LifeCyclesOptions> for core::LifeCyclesOptions {
    fn from(options: LifeCyclesOptions) -> Self {
        Self {
            command: options.command,
        }
    }
}
