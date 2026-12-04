use std::collections::HashMap;

use serde_json::Value;

use crate::native::tasks::hash_planner::HashPlanner;
use crate::native::tasks::task_hasher::TaskHasher;
use crate::native::tasks::types::TaskGraph;

/// A task's hash before its command is folded in, as `TaskHasherImpl` returns it
pub struct PartialHash {
    pub value: String,
    pub details: Value,
    /// Only when asked for
    pub inputs: Option<Value>,
}

/// Hashes tasks that have no custom hasher, off the JS thread
pub trait TaskHashing: Send + Sync {
    fn hash(
        &self,
        task_ids: Vec<String>,
        envs: HashMap<String, HashMap<String, String>>,
        collect_inputs: bool,
    ) -> anyhow::Result<HashMap<String, PartialHash>>;
}

/// `NativeTaskHasherImpl.hashTasks` with JS's hasher and planner, sharing their caches
pub struct NativeHasher {
    pub hasher: TaskHasher,
    pub planner: HashPlanner,
    /// `nativeTaskGraph(fullTaskGraph)`
    pub graph: TaskGraph,
    pub cwd: String,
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
                let hash = entry.value();
                let details = hash
                    .details
                    .iter()
                    .map(|(k, v)| (k.to_string(), Value::String(v.to_string())))
                    .collect::<serde_json::Map<_, _>>();
                let inputs = if collect_inputs {
                    Some(serde_json::to_value(&hash.inputs)?)
                } else {
                    None
                };
                Ok((
                    entry.key().clone(),
                    PartialHash {
                        value: hash.value.clone(),
                        details: details.into(),
                        inputs,
                    },
                ))
            })
            .collect()
    }
}
