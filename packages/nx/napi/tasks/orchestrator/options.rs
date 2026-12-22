//! What JS passes the orchestrator

use std::collections::HashMap;

use indexmap::IndexMap;
use napi::bindgen_prelude::{Either, Either3};
use nx_core::ipc::value::DaemonValue;
use nx_core::tasks::orchestrator::{options as core, tui};
use nx_core::tasks::types::TaskGraphEdge as CoreTaskGraphEdge;

use crate::daemon::messages::UltracacheConfigurationVersion;
use crate::ipc::js::Js;
use crate::tasks::life_cycles::LifeCyclesOptions;
use crate::tasks::types::{Task, TaskGraphEdge};
use crate::tui::lifecycle::{TuiCliArgs, TuiConfig, to_rust_tui_config};
use crate::types::NxJson;

#[napi(object)]
pub struct TaskStatic {
    pub has_batch_implementation: bool,
    pub prefer_batch: bool,
    pub batch_info_error: Option<String>,
    pub overrides_hash: String,
    /// `hashTaskCommand`, for a task without a custom hasher
    pub command_hash: Option<String>,
    /// `JSON.stringify(task.overrides)`, unless it threw
    pub overrides: Option<String>,
    /// The executor's schema in `executorSchemas`, unless its lookup threw
    pub schema: Option<u32>,
}

impl From<TaskStatic> for core::TaskStaticOptions {
    fn from(task: TaskStatic) -> Self {
        Self {
            has_batch_implementation: task.has_batch_implementation,
            prefer_batch: task.prefer_batch,
            batch_info_error: task.batch_info_error,
            overrides_hash: task.overrides_hash,
            command_hash: task.command_hash,
            overrides: task.overrides,
            schema: task.schema,
        }
    }
}

/// A batch `nextBatch` hands JS, its edges keyed by task in batch order
#[napi(object)]
pub struct ScheduledBatch {
    pub id: String,
    pub executor_name: String,
    pub dependencies: IndexMap<String, Vec<TaskGraphEdge>>,
    pub continuous_dependencies: IndexMap<String, Vec<TaskGraphEdge>>,
    pub roots: Vec<String>,
}

fn edges(edges: IndexMap<String, Vec<CoreTaskGraphEdge>>) -> IndexMap<String, Vec<TaskGraphEdge>> {
    edges
        .into_iter()
        .map(|(id, edges)| (id, edges.into_iter().map(Into::into).collect()))
        .collect()
}

impl From<core::ScheduledBatch> for ScheduledBatch {
    fn from(batch: core::ScheduledBatch) -> Self {
        Self {
            id: batch.id,
            executor_name: batch.executor_name,
            dependencies: edges(batch.dependencies),
            continuous_dependencies: edges(batch.continuous_dependencies),
            roots: batch.roots,
        }
    }
}

/// The run's options, of which only these are read
#[napi(object)]
pub struct RunOptions {
    /// `--parallel` and `--maxParallel` as given, which `getThreadPoolSize` reads
    #[napi(ts_type = "number | boolean | string")]
    pub parallel: Option<Either3<f64, bool, String>>,
    #[napi(ts_type = "number | string")]
    pub max_parallel: Option<Either<f64, String>>,
    pub skip_nx_cache: Option<bool>,
    pub capture_stderr: Option<bool>,
    pub batch: Option<bool>,
    pub verbose: Option<bool>,
}

impl From<RunOptions> for core::RunOptions {
    fn from(run: RunOptions) -> Self {
        Self {
            parallel: discrete_parallel(run.parallel, run.max_parallel),
            skip_nx_cache: run.skip_nx_cache,
            capture_stderr: run.capture_stderr,
            batch: run.batch,
            verbose: run.verbose,
        }
    }
}

/// `getThreadPoolSize`'s `--parallel`: false is 1, and true, empty or unset is
/// `maxParallel`, or 3. A value that is not a number counts as 3
fn discrete_parallel(
    parallel: Option<Either3<f64, bool, String>>,
    max_parallel: Option<Either<f64, String>>,
) -> usize {
    let number = |text: &str| text.trim().parse::<f64>().ok().filter(|n| !n.is_nan());
    let max = || match max_parallel {
        Some(Either::A(n)) if n != 0.0 && !n.is_nan() => n,
        Some(Either::B(text)) if !text.is_empty() => number(&text).unwrap_or(3.0),
        _ => 3.0,
    };
    let parallel = match parallel {
        Some(Either3::B(false)) => 1.0,
        Some(Either3::C(text)) if text == "false" => 1.0,
        None | Some(Either3::B(true)) => max(),
        Some(Either3::C(text)) if text.is_empty() || text == "true" => max(),
        Some(Either3::A(n)) => n,
        Some(Either3::C(text)) => number(&text).unwrap_or(3.0),
    };
    parallel as usize
}

/// What every daemon hashing request sends, as `DaemonBasedTaskHasher` would
#[napi(object, object_to_js = false)]
pub struct DaemonHashing {
    #[napi(ts_type = "any")]
    pub runner_options: Js<DaemonValue>,
    /// `pruneTaskGraph(fullTaskGraph)`
    #[napi(ts_type = "TaskGraph")]
    pub task_graph: Js<DaemonValue>,
    pub ultracache_configurations_version: Option<UltracacheConfigurationVersion>,
}

impl From<DaemonHashing> for core::DaemonHashing {
    fn from(hashing: DaemonHashing) -> Self {
        Self {
            runner_options: hashing.runner_options.0,
            task_graph: hashing.task_graph.0,
            ultracache_configurations_version: hashing
                .ultracache_configurations_version
                .map(Into::into),
        }
    }
}

/// What the native orchestrator needs to make the run's TUI
#[napi(object)]
pub struct TuiOptions {
    pub project_names: Vec<String>,
    /// `nxArgs`
    pub cli_args: TuiCliArgs,
    /// nx.json's `tui`
    pub config: TuiConfig,
    /// `isNxCloudUsed(nxJson)`
    pub cloud: bool,
}

impl From<TuiOptions> for tui::TuiOptions {
    fn from(options: TuiOptions) -> Self {
        let cli_args = options.cli_args.into();
        let config = to_rust_tui_config(options.config, &cli_args);
        Self {
            project_names: options.project_names,
            targets: cli_args.targets,
            config,
            cloud: options.cloud,
        }
    }
}

#[napi(object, object_to_js = false)]
pub struct OrchestratorOptions {
    pub options: RunOptions,
    /// The resolved output style
    pub output_style: String,
    /// The output style as given
    pub specified_output_style: Option<String>,
    pub workspace_root: String,
    /// `workspaceDataDirectory`, the checkout's own
    pub workspace_data_directory: String,
    /// `LOCAL_DB_NAME`, the checkout's own database in it
    pub local_db_name: String,
    /// `sharedWorkspaceDataDirectory(workspaceRoot)`, where task history and the cache index live
    pub shared_workspace_data_directory: String,
    /// `cacheDir`
    pub cache_directory: String,
    pub nx_json: NxJson,
    pub life_cycles: LifeCyclesOptions,
    /// `process.execPath`
    pub exec_path: String,
    /// `forkedNodeArgv(cli)`, which forked executors run
    pub fork_argv: Vec<String>,
    /// `forkedNodeArgv(workerPath)`, which batch workers run
    pub batch_worker_argv: Vec<String>,
    /// `fork.js`, which forks them on Windows
    pub fork_relay: String,
    pub bail: bool,
    /// `picocolors`' `isColorSupported`
    pub color_supported: bool,
    /// `output.cliName`, where a wrapper such as Lerna changed it
    pub cli_name: Option<String>,
    /// What `output.formatCommand` puts before and after its argument, where a
    /// wrapper changed it
    pub command_format: Option<Vec<String>>,
    /// Before `expandInitiatingTasksThroughNoop`
    pub initiating_task_ids: Vec<String>,
    /// `initiatingProject`
    pub initiating_project: Option<String>,
    pub hashing_deferred_task_ids: Vec<String>,
    /// `ultracacheEligibilityOptions`' `customHasherTaskIds`, with `ultracache_configurations`
    pub custom_hasher_task_ids: Option<Vec<String>>,
    /// The run's own tasks, where `graph` is the full task graph of an agent
    pub run_tasks: Option<Vec<Task>>,
    /// Each run task's hash, if hashed before the run
    pub hashes: Vec<Option<String>>,
    /// What JS reads of each producer outside the run that a task here waits on
    pub producer_statics: HashMap<String, TaskStatic>,
    /// The executor schemas tasks name by index
    pub executor_schemas: Vec<String>,
    /// Where the run shows a TUI, which the orchestrator makes and drives
    pub tui: Option<TuiOptions>,
}

impl From<OrchestratorOptions> for core::OrchestratorOptions {
    fn from(options: OrchestratorOptions) -> Self {
        Self {
            options: options.options.into(),
            output_style: options.output_style,
            specified_output_style: options.specified_output_style,
            workspace_root: options.workspace_root,
            workspace_data_directory: options.workspace_data_directory,
            local_db_name: options.local_db_name,
            shared_workspace_data_directory: options.shared_workspace_data_directory,
            cache_directory: options.cache_directory,
            nx_json: options.nx_json.into(),
            life_cycles: options.life_cycles.into(),
            exec_path: options.exec_path,
            fork_argv: options.fork_argv,
            batch_worker_argv: options.batch_worker_argv,
            fork_relay: options.fork_relay,
            bail: options.bail,
            color_supported: options.color_supported,
            cli_name: options.cli_name,
            command_format: options.command_format,
            initiating_task_ids: options.initiating_task_ids,
            initiating_project: options.initiating_project,
            hashing_deferred_task_ids: options.hashing_deferred_task_ids,
            custom_hasher_task_ids: options.custom_hasher_task_ids,
            run_tasks: options
                .run_tasks
                .map(|items| items.into_iter().map(Into::into).collect()),
            hashes: options.hashes,
            producer_statics: options
                .producer_statics
                .into_iter()
                .map(|(id, value)| (id, value.into()))
                .collect(),
            executor_schemas: options.executor_schemas,
            tui: options.tui.map(Into::into),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_parallel_as_get_thread_pool_size_does() {
        let text = |t: &str| Some(Either3::C(t.to_string()));
        assert_eq!(discrete_parallel(Some(Either3::A(5.0)), None), 5);
        assert_eq!(discrete_parallel(Some(Either3::B(false)), None), 1);
        assert_eq!(discrete_parallel(text("false"), None), 1);
        assert_eq!(discrete_parallel(None, None), 3);
        assert_eq!(discrete_parallel(Some(Either3::B(true)), None), 3);
        assert_eq!(discrete_parallel(text(""), Some(Either::A(7.0))), 7);
        assert_eq!(
            discrete_parallel(text("true"), Some(Either::B("4".into()))),
            4
        );
        assert_eq!(discrete_parallel(None, Some(Either::A(0.0))), 3);
        assert_eq!(discrete_parallel(text("6"), None), 6);
    }
}
