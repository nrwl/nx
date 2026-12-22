//! HASH_TASKS, HASH_TASKS_SETTLED and HASH_TASKS_UPFRONT, answered from the graph the daemon
//! built and the files that build read. The host supplies, once per graph,
//! what only Node reads: nx.json's named inputs, the root tsconfig and the
//! project each local executor loads from. Mirrors `InProcessTaskHasher`.

use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;

use indexmap::IndexMap;
use serde::{Deserialize, Serialize};

use crate::daemon::graph::{hashing_graph, named_inputs};
use crate::hasher::hash_array;
use crate::ipc::serde_value::{from_value, to_value};
use crate::ipc::value::DaemonValue;
use crate::project_graph::assemble::built::BuiltGraph;
use crate::tasks::hashing::hash_planner::HashPlanner;
use crate::tasks::hashing::task_hasher::{HashDetails, HasherOptions, SettledHashes, TaskHasher};
use crate::tasks::types::{Task, TaskGraph};
use crate::types::NxJson;
use crate::ultracache::UltracacheConfigurationStore;

use super::reply;
use super::state::State;

/// The planner and hasher for one graph revision.
pub struct Hasher {
    revision: u32,
    planner: HashPlanner,
    hasher: TaskHasher,
}

/// What `NativeTaskHasherImpl` reads in Node before it builds its hasher.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct HasherInputs {
    nx_json: DaemonValue,
    ts_config: String,
    paths: HashMap<String, Vec<String>>,
    root_ts_config_path: Option<String>,
    executor_projects: HashMap<String, String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HashTasksRequest {
    #[serde(default)]
    runner_options: Option<DaemonValue>,
    task_envs: SharedTaskEnvs,
    tasks: Vec<Task>,
    task_graph: TaskGraph,
    cwd: String,
    #[serde(default)]
    collect_inputs: Option<bool>,
    #[serde(default)]
    ultracache_configurations_version: Option<UltracacheVersion>,
}

/// One env per distinct environment, and each task's index into them.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SharedTaskEnvs {
    envs: Vec<HashMap<String, String>>,
    env_index_by_task: HashMap<String, usize>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UltracacheVersion {
    commit: String,
    fetched_at: i64,
}

/// Which request asks for the hashes, and so how they are answered.
#[derive(Clone, Copy, PartialEq)]
pub enum Answer {
    /// Each task's hash, in task order; one failure fails the request.
    All,
    /// Each task's hash or its error, in task order.
    Settled,
    /// Hashes by task, without the tasks the planner defers to where they run.
    Upfront,
}

/// One task's answer to HASH_TASKS_SETTLED.
#[derive(Serialize)]
#[serde(untagged)]
enum SettledHash {
    Failed { error: String },
    Hashed(Hash),
}

/// A task's hash as `createHashDetails` builds it.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Hash {
    value: String,
    details: Details,
    inputs: Inputs,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Details {
    command: String,
    /// In the order the hasher produced them, as JS receives them.
    nodes: IndexMap<String, String>,
    implicit_deps: BTreeMap<String, String>,
    runtime: BTreeMap<String, String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Inputs {
    files: Vec<String>,
    runtime: Vec<String>,
    environment: Vec<String>,
    dep_outputs: Vec<String>,
    external: Vec<String>,
}

/// Hashes the request's tasks.
pub async fn hash_tasks(
    state: &Arc<State>,
    request: HashTasksRequest,
    answer: Answer,
) -> anyhow::Result<Vec<u8>> {
    let graph = super::graph::current(state).await;
    let Some((revision, build)) = state.latest_build.lock().clone() else {
        anyhow::bail!("The project graph has errors, so its tasks cannot be hashed");
    };
    if graph.revision != Some(revision) {
        anyhow::bail!("The project graph has errors, so its tasks cannot be hashed");
    }
    let hasher = hasher_for(state, revision, &build, request.runner_options.as_ref()).await?;
    let configurations = match &request.ultracache_configurations_version {
        Some(version) => ultracache_configurations(state, version),
        None => None,
    };
    let custom_hasher_task_ids: Vec<String> = match &configurations {
        // Executors resolve in Node, so only the host can tell.
        Some(_) => from_value(
            &state
                .call_host("CUSTOM_HASHER_TASK_IDS", to_value(&request.task_graph)?)
                .await?,
        )?,
        None => vec![],
    };

    tokio::task::spawn_blocking(move || {
        let task_ids: Vec<&str> = request.tasks.iter().map(|t| t.id.as_str()).collect();
        let envs: HashMap<String, HashMap<String, String>> = request
            .task_envs
            .env_index_by_task
            .iter()
            .filter_map(|(task, index)| {
                Some((task.clone(), request.task_envs.envs.get(*index)?.clone()))
            })
            .collect();
        if answer == Answer::Settled {
            let plans = hasher.planner.get_plans_settled(
                task_ids,
                &request.task_graph,
                configurations.as_ref(),
                &custom_hasher_task_ids,
            );
            let settled = hasher.hasher.hash_plans_settled(
                &plans,
                request.tasks.iter().map(|t| t.id.clone()).collect(),
                envs,
                request.cwd,
                request.collect_inputs,
            )?;
            return reply::encode(&settle(&request.tasks, settled));
        }
        let plans = hasher.planner.get_plans_internal(
            task_ids,
            &request.task_graph,
            configurations.as_ref(),
            &custom_hasher_task_ids,
        )?;
        let hashes = if answer == Answer::Upfront {
            hasher
                .hasher
                .hash_plans_upfront(&plans, envs, request.cwd, request.collect_inputs)?
        } else {
            hasher
                .hasher
                .hash_plans(&plans, envs, request.cwd, request.collect_inputs)?
        };
        let mut hashes: HashMap<String, HashDetails> = hashes.0.into_iter().collect();
        if answer == Answer::Upfront {
            // In task order, as `hashTasksUpfront` builds its result.
            let by_task: IndexMap<String, Hash> = request
                .tasks
                .iter()
                .filter_map(|task| Some((task.id.clone(), hash(task, hashes.remove(&task.id)?))))
                .collect();
            reply::encode(&by_task)
        } else {
            let in_order = request
                .tasks
                .iter()
                .map(|task| {
                    let details = hashes
                        .remove(&task.id)
                        .ok_or_else(|| anyhow::anyhow!("No hash for task {}", task.id))?;
                    Ok(hash(task, details))
                })
                .collect::<anyhow::Result<Vec<Hash>>>()?;
            reply::encode(&in_order)
        }
    })
    .await?
}

fn settle(tasks: &[Task], settled: SettledHashes) -> Vec<SettledHash> {
    let mut hashes: HashMap<String, HashDetails> = settled.hashes.0.into_iter().collect();
    let mut failed = settled.failed;
    tasks
        .iter()
        .map(
            |task| match (failed.remove(&task.id), hashes.remove(&task.id)) {
                (Some(e), _) => SettledHash::Failed {
                    error: format!("{e:#}"),
                },
                (None, Some(details)) => SettledHash::Hashed(hash(task, details)),
                (None, None) => SettledHash::Failed {
                    error: format!("No hash for task {}", task.id),
                },
            },
        )
        .collect()
}

/// The hasher for this revision, built once and kept until the graph changes.
async fn hasher_for(
    state: &Arc<State>,
    revision: u32,
    build: &Arc<BuiltGraph>,
    runner_options: Option<&DaemonValue>,
) -> anyhow::Result<Arc<Hasher>> {
    let mut stored = state.hasher.lock().await;
    if let Some(hasher) = stored.as_ref().filter(|h| h.revision == revision) {
        return Ok(Arc::clone(hasher));
    }
    let inputs: HasherInputs =
        from_value(&state.call_host("HASHER_INPUTS", DaemonValue::Null).await?)?;
    // As `InProcessTaskHasher`, the first request after a graph change decides.
    let selectively_hash_ts_config = runner_options
        .and_then(|options| options.get("selectivelyHashTsConfig"))
        .and_then(DaemonValue::as_bool)
        .unwrap_or(false);
    let build = Arc::clone(build);
    let workspace_root = state.options.args.workspace_root.clone();
    let hasher = tokio::task::spawn_blocking(move || -> anyhow::Result<Hasher> {
        let graph = Arc::new(
            hashing_graph(
                &to_value(build.graph().as_ref())?,
                &inputs.executor_projects,
            )
            .map_err(anyhow::Error::msg)?,
        );
        let nx_json = NxJson {
            named_inputs: named_inputs(&inputs.nx_json).map_err(anyhow::Error::msg)?,
            max_cache_size: None,
        };
        let files = build.file_references();
        Ok(Hasher {
            revision,
            planner: HashPlanner::new(nx_json, &graph),
            hasher: TaskHasher::new(
                workspace_root,
                &graph,
                &files.project_files,
                &files.all_workspace_files,
                inputs.ts_config.into_bytes(),
                inputs.paths,
                inputs.root_ts_config_path,
                Some(HasherOptions {
                    selectively_hash_ts_config,
                }),
                &files.reader,
            ),
        })
    })
    .await??;
    let hasher = Arc::new(hasher);
    *stored = Some(Arc::clone(&hasher));
    Ok(hasher)
}

/// `getUltracacheConfigurationsForVersion`: none when the version cannot be
/// read.
fn ultracache_configurations(
    state: &State,
    version: &UltracacheVersion,
) -> Option<crate::ultracache::UltracacheConfigurations> {
    let db = state.db().ok()?;
    UltracacheConfigurationStore::new(&db)
        .ok()?
        .get_version(version.commit.clone(), version.fetched_at)
}

fn hash(task: &Task, hashed: HashDetails) -> Hash {
    let command = command(task);
    let mut nodes = IndexMap::new();
    let _ = hashed.details.try_for_each::<()>(|key, value| {
        nodes.insert(key.to_string(), value.to_string());
        Ok(())
    });
    Hash {
        value: hash_array(vec![Some(hashed.value), Some(command.clone())]),
        details: Details {
            command,
            nodes,
            implicit_deps: BTreeMap::new(),
            runtime: BTreeMap::new(),
        },
        inputs: Inputs {
            files: hashed.inputs.files,
            runtime: hashed.inputs.runtime,
            environment: hashed.inputs.environment,
            dep_outputs: hashed.inputs.dep_outputs,
            external: hashed.inputs.external,
        },
    }
}

/// `hashCommand`: the target and its overrides, sorted by key, without
/// `__overrides_unparsed__`.
fn command(task: &Task) -> String {
    let overrides: BTreeMap<&String, &serde_json::Value> = task
        .overrides
        .as_object()
        .into_iter()
        .flatten()
        .filter(|(key, _)| key.as_str() != "__overrides_unparsed__")
        .collect();
    hash_array(vec![
        Some(task.target.project.clone()),
        Some(task.target.target.clone()),
        Some(task.target.configuration.clone().unwrap_or_default()),
        Some(serde_json::to_string(&overrides).unwrap_or_else(|_| "{}".into())),
    ])
}
