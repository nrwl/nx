//! Requests answered by the plugins the graph engine loaded, so the JS host
//! loads no plugin workers of its own. Mirrors `handle-tasks-execution-hooks`
//! and `handle-get-plugin-capabilities`.

use std::sync::Arc;

use futures::future::try_join_all;
use indexmap::IndexMap;
use serde::Serialize;

use crate::ipc::framing::Format;
use crate::ipc::serde_value::from_value;
use crate::ipc::value::DaemonValue;
use crate::models::plugins::PreTasksExecutionContext;
use crate::plugins::isolation::error::Failure;
use crate::plugins::isolation::messages::MaybeStubbedPostTasksExecutionContext;
use crate::project_graph::engine::registry::{LoadedPlugins, PluginSource, RegisteredPlugin};

use super::reply;
use super::state::State;

pub const TYPES: [&str; 4] = [
    "GET_PLUGIN_CAPABILITIES",
    "PRE_TASKS_EXECUTION",
    "POST_TASKS_EXECUTION",
    "SHOULD_RUN_POST_TASKS_EXECUTION",
];

pub enum Handled {
    Reply(Vec<u8>),
    /// The description and message of an error reply.
    Failed(&'static str, String),
    /// No build has loaded plugins, so the host loads them to answer.
    NotLoaded,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Capabilities<'a> {
    // Absent rather than null, as JS leaves an undefined key out.
    #[serde(skip_serializing_if = "Option::is_none")]
    create_nodes_pattern: Option<&'a str>,
    has_create_dependencies: bool,
    has_create_metadata: bool,
    has_pre_tasks_execution: bool,
    has_post_tasks_execution: bool,
}

/// Answers `kind`, one of `TYPES`, from the plugins the last build loaded.
/// None of them reads the graph, so none waits for the watch to settle.
pub async fn handle(
    state: &Arc<State>,
    kind: &str,
    message: DaemonValue,
    format: Format,
) -> anyhow::Result<Handled> {
    let Some(engine) = state.context().graph_engine() else {
        return Ok(Handled::NotLoaded);
    };
    let Some(plugins) = engine.plugins().await else {
        return Ok(Handled::NotLoaded);
    };
    let context = || message.get("context").cloned().unwrap_or(DaemonValue::Null);
    Ok(match kind {
        "GET_PLUGIN_CAPABILITIES" => {
            let capabilities: Vec<_> = plugins
                .plugins
                .iter()
                .map(|plugin| Capabilities {
                    create_nodes_pattern: plugin.create_nodes_pattern.as_deref(),
                    has_create_dependencies: plugin.has_create_dependencies,
                    has_create_metadata: plugin.has_create_metadata,
                    has_pre_tasks_execution: plugin.has_pre_tasks_execution,
                    has_post_tasks_execution: plugin.has_post_tasks_execution,
                })
                .collect();
            Handled::Reply(reply::encode(&capabilities, format)?)
        }
        "SHOULD_RUN_POST_TASKS_EXECUTION" => {
            let any = with_hook(&plugins, |p| p.has_post_tasks_execution)
                .next()
                .is_some();
            Handled::Reply(reply::encode(&any, format)?)
        }
        "PRE_TASKS_EXECUTION" => {
            let context: PreTasksExecutionContext = from_value(&context())?;
            let runs = with_hook(&plugins, |p| p.has_pre_tasks_execution)
                .map(|host| host.pre_tasks_execution(context.clone()));
            match try_join_all(runs).await {
                Ok(envs) => {
                    let envs: Vec<IndexMap<String, String>> =
                        envs.into_iter().map(Option::unwrap_or_default).collect();
                    Handled::Reply(reply::encode(&envs, format)?)
                }
                Err(failure) => Handled::Failed(
                    "Error when running preTasksExecution.",
                    message_of(&failure),
                ),
            }
        }
        "POST_TASKS_EXECUTION" => {
            let context: MaybeStubbedPostTasksExecutionContext = from_value(&context())?;
            let runs = with_hook(&plugins, |p| p.has_post_tasks_execution)
                .map(|host| host.post_tasks_execution(context.clone()));
            match try_join_all(runs).await {
                Ok(_) => Handled::Reply(reply::encode(&serde_json::json!({}), format)?),
                Err(failure) => Handled::Failed(
                    "Error when running postTasksExecution.",
                    message_of(&failure),
                ),
            }
        }
        _ => anyhow::bail!("{kind} is not a plugin request"),
    })
}

fn with_hook<'a>(
    plugins: &'a LoadedPlugins,
    has_hook: impl Fn(&RegisteredPlugin) -> bool + 'a,
) -> impl Iterator<Item = &'a crate::plugins::isolation::host::PluginHost> + 'a {
    plugins
        .plugins
        .iter()
        .filter(move |plugin| has_hook(plugin))
        .filter_map(|plugin| match &plugin.source {
            PluginSource::Hosted(host) => Some(host),
            PluginSource::Core(_) => None,
        })
}

fn message_of(failure: &Failure) -> String {
    match failure {
        Failure::Host(error) => error.to_string(),
        Failure::Worker(thrown) => thrown
            .get("message")
            .and_then(DaemonValue::as_str)
            .map(str::to_owned)
            .unwrap_or_else(|| "The plugin threw".into()),
    }
}
