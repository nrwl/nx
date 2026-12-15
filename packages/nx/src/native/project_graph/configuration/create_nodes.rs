//! The createNodes half of `createProjectConfigurationsWithPlugins` in
//! project-graph/utils/project-configuration-utils.ts: runs every plugin's
//! `createNodes` and collects its results, keeping the partial results a
//! plugin reports with an `AggregateCreateNodesError`.

use futures::future::{BoxFuture, join_all};
use std::sync::Arc;
use std::time::Instant;

use super::value::{Object, Value};
use crate::native::ipc::message_pack;
use crate::native::models::plugins::CreateNodesResult;
use crate::native::project_graph::assemble::{GraphHook, OnHookSettled, PluginFailure};

/// `CreateNodesResultEntry`: `[plugin, file, result, pluginIndex?]`.
#[derive(Debug, Clone)]
pub struct CreateNodesResultEntry {
    pub plugin: String,
    pub file: String,
    pub result: CreateNodesResult,
    /// Set only on partial results recovered from a failed plugin.
    pub plugin_index: Option<u32>,
}

/// `[plugin, file, result]` per config file.
pub type PluginCreateNodesResults = Vec<(String, String, CreateNodesResult)>;

/// A plugin as createNodes sees it.
pub trait NodesPlugin: Send + Sync {
    fn name(&self) -> &str;
    /// Its position in nx.json `plugins`, unset for default plugins.
    fn index(&self) -> Option<u32>;
    fn create_nodes(
        &self,
        config_files: Vec<String>,
    ) -> BoxFuture<'static, Result<PluginCreateNodesResults, PluginFailure>>;
}

pub struct NodesPluginRun {
    pub plugin: Arc<dyn NodesPlugin>,
    pub config_files: Vec<String>,
    /// Results a previous call already produced for these files, which stand
    /// in for running the plugin again.
    pub held: Option<PluginCreateNodesResults>,
}

/// A plugin whose createNodes failed: what it threw, by plugin.
#[derive(Debug, Clone)]
pub struct CreateNodesFailure {
    pub plugin_name: String,
    pub plugin_index: Option<u32>,
    pub cause: PluginFailure,
}

pub struct CreateNodesOutcome {
    /// One list per plugin, in the order the plugins were given.
    pub results: Vec<Vec<CreateNodesResultEntry>>,
    pub failures: Vec<CreateNodesFailure>,
}

pub async fn run_create_nodes(
    runs: Vec<NodesPluginRun>,
    on_settled: &OnHookSettled<'_>,
) -> CreateNodesOutcome {
    let calls = runs.iter().map(|run| {
        let held = run.held.clone();
        let call = held
            .is_none()
            .then(|| run.plugin.create_nodes(run.config_files.clone()));
        async move {
            let started = Instant::now();
            let result = match (held, call) {
                (Some(held), _) => Ok(held),
                (None, Some(call)) => call.await,
                (None, None) => Ok(Vec::new()),
            };
            on_settled(GraphHook::CreateNodes, run.plugin.name(), started.elapsed());
            result
        }
    });
    let settled = join_all(calls).await;

    let mut results = Vec::with_capacity(runs.len());
    let mut failures = Vec::new();
    for (run, outcome) in runs.iter().zip(settled) {
        let name = run.plugin.name().to_string();
        let index = run.plugin.index();
        match outcome {
            Ok(entries) => results.push(
                entries
                    .into_iter()
                    .map(|(plugin, file, result)| CreateNodesResultEntry {
                        plugin,
                        file,
                        result,
                        plugin_index: None,
                    })
                    .collect(),
            ),
            Err(cause) => {
                results.push(
                    partial_results(&cause)
                        .into_iter()
                        .map(|(file, result)| CreateNodesResultEntry {
                            plugin: name.clone(),
                            file,
                            result,
                            plugin_index: index,
                        })
                        .collect(),
                );
                failures.push(CreateNodesFailure {
                    plugin_name: name,
                    plugin_index: index,
                    cause,
                });
            }
        }
    }
    CreateNodesOutcome { results, failures }
}

/// `[file, result]` pairs an `AggregateCreateNodesError` carried; nothing
/// for any other failure. A result the typed model cannot read is dropped.
fn partial_results(cause: &PluginFailure) -> Vec<(String, CreateNodesResult)> {
    let PluginFailure::Thrown(Value::Object(error)) = cause else {
        return Vec::new();
    };
    if !is_aggregate_create_nodes_error(error) {
        return Vec::new();
    }
    let Some(Value::Array(partial)) = error.get("partialResults") else {
        return Vec::new();
    };
    partial
        .iter()
        .filter_map(|entry| match entry.as_array()? {
            [file, result, ..] => Some((file.as_str()?.to_string(), typed_result(result)?)),
            _ => None,
        })
        .collect()
}

/// Reads a result through MessagePack, the format workers send it in, which
/// keeps key order (and with it `"..."` positions) intact.
pub(crate) fn typed_result(result: &Value) -> Option<CreateNodesResult> {
    let payload = message_pack::encode(result).ok()?;
    message_pack::deserialize(&payload, None).ok()
}

/// `isAggregateCreateNodesError` for a value a worker sent.
pub fn is_aggregate_create_nodes_error(error: &Object) -> bool {
    error.get("name").and_then(Value::as_str) == Some("AggregateCreateNodesError")
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures::FutureExt;

    struct Fake {
        name: &'static str,
        index: Option<u32>,
        answer: Result<PluginCreateNodesResults, PluginFailure>,
    }

    impl NodesPlugin for Fake {
        fn name(&self) -> &str {
            self.name
        }
        fn index(&self) -> Option<u32> {
            self.index
        }
        fn create_nodes(
            &self,
            _: Vec<String>,
        ) -> BoxFuture<'static, Result<PluginCreateNodesResults, PluginFailure>> {
            let answer = self.answer.clone();
            async move { answer }.boxed()
        }
    }

    fn value(json: &str) -> Value {
        serde_json::from_str(json).unwrap()
    }

    fn result(json: &str) -> CreateNodesResult {
        serde_json::from_str(json).unwrap()
    }

    fn run(fake: Fake, held: Option<PluginCreateNodesResults>) -> NodesPluginRun {
        NodesPluginRun {
            plugin: Arc::new(fake),
            config_files: vec!["a/project.json".into()],
            held,
        }
    }

    #[tokio::test]
    async fn keeps_results_in_plugin_order_and_recovers_partial_results() {
        let ok = Fake {
            name: "ok",
            index: Some(0),
            answer: Ok(vec![(
                "ok".into(),
                "a/project.json".into(),
                result(r#"{"projects":{"a":{}}}"#),
            )]),
        };
        let failed = Fake {
            name: "failed",
            index: Some(1),
            answer: Err(PluginFailure::Thrown(value(
                r#"{"name":"AggregateCreateNodesError","message":"x","errors":[["b/x.json",{"message":"bad"}]],"partialResults":[["c/x.json",{"projects":{"c":{"targets":{"build":{"cache":true,"...":true,"dependsOn":["^build"]}}}}}]]}"#,
            ))),
        };
        let thrown = Fake {
            name: "thrown",
            index: None,
            answer: Err(PluginFailure::Thrown(value(
                r#"{"name":"Error","message":"boom"}"#,
            ))),
        };

        let outcome = run_create_nodes(
            vec![run(ok, None), run(failed, None), run(thrown, None)],
            &|_, _, _| {},
        )
        .await;

        let files: Vec<Vec<(String, Option<u32>)>> = outcome
            .results
            .iter()
            .map(|r| r.iter().map(|e| (e.file.clone(), e.plugin_index)).collect())
            .collect();
        assert_eq!(
            files,
            [
                vec![("a/project.json".to_string(), None)],
                vec![("c/x.json".to_string(), Some(1))],
                vec![],
            ]
        );
        let recovered = &outcome.results[1][0].result.projects.as_ref().unwrap()["c"];
        let spread = recovered.targets.as_ref().unwrap()["build"]
            .spread
            .as_ref()
            .unwrap();
        assert_eq!(
            (spread.before.as_slice(), spread.after.as_slice()),
            (&["cache".to_string()][..], &["dependsOn".to_string()][..])
        );

        let failed: Vec<&str> = outcome
            .failures
            .iter()
            .map(|f| f.plugin_name.as_str())
            .collect();
        assert_eq!(failed, ["failed", "thrown"]);
    }

    #[tokio::test]
    async fn held_results_stand_in_for_running_the_plugin() {
        let never = Fake {
            name: "held",
            index: None,
            answer: Err(PluginFailure::Message("should not run".into())),
        };
        let held = vec![("held".into(), "a/project.json".into(), result("{}"))];
        let outcome = run_create_nodes(vec![run(never, Some(held))], &|_, _, _| {}).await;
        assert!(outcome.failures.is_empty());
        assert_eq!(outcome.results[0].len(), 1);
    }
}
