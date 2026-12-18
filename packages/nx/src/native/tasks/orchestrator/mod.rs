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
mod launcher;
mod life_cycle;
mod napi;
#[allow(clippy::module_inception)]
mod orchestrator;
pub mod output;
mod processing;
mod readiness_tracker;
mod run_steps;
mod running_tasks;
mod runs;
mod schedule_oracle;
mod state;
mod task_env;
mod task_loop_detector;
mod task_reads;
#[cfg(all(test, unix))]
mod tests;
mod tui;
mod workers;

use super::graph::{EdgeKind, IndexedTaskGraph, PerTask, TaskIdx};
use super::hashing::task_hashing::TaskHashing;
use super::life_cycles::{CommandEnd, EndedTask, now_ms};
use super::schedule::{BatchExecutorInfo, BatchMode, ScheduleOracle, TasksSchedule};
use crate::native::cache::cache::{
    CacheRestore, CachedOutputs, CachedResult, NxCache, TerminalOutputRecord,
};
use crate::native::cache::http_remote_cache::HttpRemoteCache;
use crate::native::daemon::client::DaemonClient;
use crate::native::daemon::error::DaemonClientError;
use crate::native::daemon::messages::DaemonRequest;
use crate::native::hasher::hash_array;
use crate::native::metrics::collector::TaskProcessRegistrar;
use crate::native::project_graph::types::ProjectGraph;
use crate::native::project_graph::utils::count_dependents;
pub use crate::native::tasks::batch_graph::BatchGraph;
use crate::native::tasks::running_tasks_service::{RunningTasksService, TaskReadiness};
use crate::native::tasks::task_history::NxTaskHistory;
use crate::native::tasks::task_invocation_tracker::TaskInvocationTracker;
use crate::native::tasks::task_io::{TaskInputInfo, TaskOutputsUpdate};
use crate::native::tasks::types::Task;
use crate::native::workspace::outputs_tracking::{OutputFile, TaskOutputs};
use anyhow::anyhow;
use background::{AWAITED_PANIC, BackgroundJobs, panic_message};
use batch::Batches;
use caching::*;
pub use caching::{
    LocalCache, OutputsDaemon, RemoteCache, RemoteCacheSource, db_cache_enabled, logger_warn,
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
pub use launcher::readiness::{
    LaunchCheck, ProbeVerdict, ProducerReadyWhen, ProducerWait, ReadyWait, ReadyWhenInputs,
    SharedCheck,
};
pub use launcher::{BatchWorker, LivePids, kill_live_pids};
use launcher::{LaunchConfig, PlanSources, TaskLauncher, printable_command};
use life_cycle::{CompositeLifeCycle, JsEnd, LifeCycle, Printed, TasksEnded};
pub use orchestrator::*;
use output::paint;
use processing::TaskProcessor;
use readiness_tracker::{ReadinessConfig, ReadinessTracker};
pub use running_tasks::RunningTasks;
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
