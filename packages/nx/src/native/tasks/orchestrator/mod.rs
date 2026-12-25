/// The target of the orchestrator's own logs
pub const LOG_TARGET: &str = module_path!();

mod background;
mod batch;
mod caching;
mod cleanup;
mod command_planning;
mod continuous;
mod discrete;
mod groups;
mod hash_tasks;
pub mod host;
mod jobs;
mod launcher;
mod life_cycle;
pub mod options;
#[allow(clippy::module_inception)]
mod orchestrator;
pub mod output;
mod processing;
mod readiness_tracker;
mod run_steps;
mod runs;
mod schedule_oracle;
mod state;
mod task_env;
mod task_loop_detector;
pub mod task_orchestrator;
mod task_reads;
#[cfg(all(test, unix))]
mod tests;
pub mod tui;
mod workers;

use super::graph::{EdgeKind, IndexedTaskGraph, PerTask, TaskIdx};
use super::hashing::task_hashing::TaskHashing;
use super::life_cycles::{CommandEnd, EndedTask, now_ms};
use super::schedule::{BatchExecutorInfo, BatchMode, ScheduleOracle, TasksSchedule};
use crate::cache::cache::{
    CacheRestore, CachedOutputs, CachedResult, NxCache, TerminalOutputRecord,
};
use crate::cache::http_remote_cache::HttpRemoteCache;
use crate::daemon::client::DaemonClient;
use crate::daemon::messages::DaemonRequest;
use crate::hasher::hash_array;
use crate::metrics::collector::TaskProcessRegistrar;
use crate::project_graph::hashing::HashingProjectGraph;
use crate::project_graph::utils::count_dependents;
pub use crate::tasks::batch_graph::BatchGraph;
use crate::tasks::running_tasks_service::TaskReadiness;
use crate::tasks::task_history::NxTaskHistory;
use crate::tasks::task_invocation_tracker::TaskInvocationTracker;
use crate::tasks::task_io::{TaskInputInfo, TaskOutputsUpdate};
use crate::tasks::types::Task;
use crate::workspace::outputs_tracking::{OutputFile, TaskOutputs};
use anyhow::anyhow;
use background::{AWAITED_PANIC, BackgroundJobs, panic_message};
use batch::Batches;
use caching::*;
pub use caching::{
    LocalCache, OnRuntime, OutputsDaemon, RemoteCache, RemoteCacheError, RemoteCacheSource,
    db_cache_enabled, logger_warn,
};
pub use continuous::StartOutcome;
use continuous::{ContinuousTasks, gate};
use futures::future::{LocalBoxFuture, Shared, join_all};
use futures::{FutureExt, StreamExt, TryStreamExt};
use groups::Groups;
use hash_tasks::TaskHashes;
use host::{
    CachedTask, HashedTask, Host, HostCalls, PostRun, PrintedTask, RemoteCacheKind, StatusUpdate,
    TaskResult, TaskStatus, TaskTimes, TuiTaskStatus,
};
pub use launcher::log_matcher::LogMatcher;
pub use launcher::readiness::{
    LaunchCheck, ProbeVerdict, ProducerReadyWhen, ProducerWait, ReadinessProbe,
    ReadinessProbeConfig, ReadyWait, ReadyWhenInputs, SharedCheck,
};
pub use launcher::{BatchWorker, JsHandle, LivePids, RunningTasksTable, kill_live_pids};
use launcher::{LaunchConfig, PlanSources, TaskLauncher, printable_command};
use life_cycle::{CompositeLifeCycle, JsEnd, LifeCycle, Printed, TasksEnded};
pub use orchestrator::*;
use output::paint;
use processing::TaskProcessor;
use readiness_tracker::{ReadinessConfig, ReadinessTracker};
use runs::{ContinuousEntry, ReadinessError, StopReason, TaskRuns};
pub use schedule_oracle::StaticOracle;
pub use state::*;
use std::cell::{Cell, RefCell};
use std::collections::{HashMap, HashSet};
use std::rc::Rc;
use std::sync::Arc;
use std::time::Instant;
use task_env::{DotEnvTarget, TaskEnvs};
pub use task_env::{ProcessEnv, batch_env};
use task_loop_detector::TaskLoopDetector;
use tokio::sync::Notify;
use workers::Workers;
