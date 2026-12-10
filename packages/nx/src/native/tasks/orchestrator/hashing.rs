use std::collections::HashMap;

use serde_json::Value;

pub use crate::native::tasks::details::HashedTask as DetailsRow;
use crate::native::tasks::details::TaskDetails;
use crate::native::tasks::hash_planner::HashPlanner;
use crate::native::tasks::task_hasher::{HashDetails, HashInputs, TaskHasher};
use crate::native::tasks::types::TaskGraph;

/// A task's hash before its command is folded in, as `TaskHasherImpl` returns it
pub struct PartialHash {
    pub value: String,
    pub details: Value,
    /// Only when asked for
    pub inputs: Option<HashInputs>,
}

/// Hashes tasks that have no custom hasher, off the JS thread
pub trait TaskHashing: Send + Sync {
    fn hash(
        &self,
        task_ids: Vec<String>,
        envs: HashMap<String, HashMap<String, String>>,
        collect_inputs: bool,
    ) -> anyhow::Result<HashMap<String, PartialHash>>;

    /// `TaskDetails.recordTaskDetails`, as JS's hasher records them
    fn record_details(&self, tasks: Vec<DetailsRow>) -> anyhow::Result<()>;
}

/// `NativeTaskHasherImpl.hashTasks` with JS's hasher and planner, sharing their caches
pub struct NativeHasher {
    pub hasher: TaskHasher,
    pub planner: HashPlanner,
    /// `nativeTaskGraph(fullTaskGraph)`
    pub graph: TaskGraph,
    pub cwd: String,
    /// `getTaskDetails()`'s, on the shared db
    pub details: TaskDetails,
}

impl TaskHashing for NativeHasher {
    fn hash(
        &self,
        task_ids: Vec<String>,
        envs: HashMap<String, HashMap<String, String>>,
        collect_inputs: bool,
    ) -> anyhow::Result<HashMap<String, PartialHash>> {
        let ids = task_ids.iter().map(String::as_str).collect();
        let plans = self
            .planner
            .get_plans_internal(ids, &self.graph, None, &[])?;
        let hashes =
            self.hasher
                .hash_planned(&plans, envs, self.cwd.clone(), Some(collect_inputs))?;
        hashes
            .0
            .iter()
            .map(|entry| {
                Ok((
                    entry.key().clone(),
                    partial_hash(entry.value(), collect_inputs)?,
                ))
            })
            .collect()
    }

    fn record_details(&self, tasks: Vec<DetailsRow>) -> anyhow::Result<()> {
        self.details.record_task_details(tasks)
    }
}

/// What `hashTasks` hands back for one task, as JSON
fn partial_hash(hash: &HashDetails, collect_inputs: bool) -> anyhow::Result<PartialHash> {
    let details = hash
        .details
        .iter()
        .map(|(k, v)| (k.to_string(), Value::String(v.to_string())))
        .collect::<serde_json::Map<_, _>>();
    let inputs = collect_inputs.then(|| hash.inputs.clone());
    Ok(PartialHash {
        value: hash.value.clone(),
        details: details.into(),
        inputs,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::native::types::{SharedStr, SharedStrMap};
    use serde_json::json;

    fn details() -> HashDetails {
        HashDetails {
            value: "partial".into(),
            details: SharedStrMap::from(HashMap::from([(
                SharedStr::from("AllExternalDependencies".to_string()),
                SharedStr::from("e".to_string()),
            )])),
            inputs: HashInputs {
                files: vec!["a.ts".into()],
                runtime: vec![],
                environment: vec!["A".into()],
                dep_outputs: vec!["dist/b/x.js".into()],
                external: vec![],
            },
        }
    }

    #[test]
    fn a_partial_hash_holds_the_details_and_the_inputs_as_js_reads_them() {
        let hash = partial_hash(&details(), true).unwrap();
        assert_eq!(hash.value, "partial");
        assert_eq!(hash.details, json!({ "AllExternalDependencies": "e" }));
        assert_eq!(
            serde_json::to_value(hash.inputs).unwrap(),
            json!({
                "files": ["a.ts"],
                "runtime": [],
                "environment": ["A"],
                "depOutputs": ["dist/b/x.js"],
                "external": [],
            })
        );
    }

    #[test]
    fn inputs_are_left_out_unless_asked_for() {
        assert!(partial_hash(&details(), false).unwrap().inputs.is_none());
    }
}
