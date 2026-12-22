use std::collections::HashMap;
use std::sync::Arc;

use napi::bindgen_prelude::{ClassInstance, External};
use nx_core::project_graph::hashing::HashingProjectGraph;
use nx_core::tasks::hashing::hash_planner as core;
use nx_core::tasks::types::{HashPlans, TaskGraph as CoreTaskGraph};

use crate::tasks::types::TaskGraph;
use crate::tasks::ultracache_eligibility::UltracacheEligibilityOptions;
use crate::types::NxJson;
use crate::ultracache::UltracacheConfigurations;

/// Shares its state, memos included, with clones such as the native orchestrator's
#[napi]
pub struct HashPlanner {
    pub(super) inner: core::HashPlanner,
}

#[napi]
impl HashPlanner {
    #[napi(constructor)]
    pub fn new(
        nx_json: NxJson,
        #[napi(ts_arg_type = "ExternalObject<HashingProjectGraph>")] project_graph: &External<
            Arc<HashingProjectGraph>,
        >,
    ) -> Self {
        Self {
            inner: core::HashPlanner::new(nx_json.into(), project_graph),
        }
    }

    /// `configurations` is this run's Ultracache configurations; a task with an
    /// eligible entry hashes its observed reads instead of its declared
    /// filesets, except `always` ones.
    /// `options` carries the task ids decided in JS, where executors and
    /// target configuration are resolved.
    #[napi(ts_return_type = "Record<string, string[]>")]
    pub fn get_plans(
        &self,
        task_ids: Vec<String>,
        task_graph: TaskGraph,
        configurations: Option<ClassInstance<'_, UltracacheConfigurations>>,
        options: Option<UltracacheEligibilityOptions>,
    ) -> anyhow::Result<HashMap<String, Vec<String>>> {
        let task_ids: Vec<&str> = task_ids.iter().map(|s| s.as_str()).collect();
        let custom_hasher_task_ids = custom_hasher_task_ids(options);
        let plans = self.inner.get_plans_materialized(
            task_ids,
            task_graph.into(),
            configurations.as_deref().map(|c| &c.inner),
            &custom_hasher_task_ids,
        )?;
        Ok(plans
            .into_iter()
            .map(|(task_id, instructions)| {
                let instructions = instructions.iter().map(ToString::to_string).collect();
                (task_id, instructions)
            })
            .collect())
    }

    /// `task_graph` is a `taskGraphReference`, so a graph planned against many
    /// times crosses N-API once
    #[napi(ts_return_type = "ExternalObject<Record<string, Array<HashInstruction>>>")]
    pub fn get_plans_reference(
        &self,
        task_ids: Vec<String>,
        #[napi(ts_arg_type = "ExternalObject<TaskGraph>")] task_graph: &External<CoreTaskGraph>,
        configurations: Option<ClassInstance<'_, UltracacheConfigurations>>,
        options: Option<UltracacheEligibilityOptions>,
    ) -> anyhow::Result<External<HashPlans>> {
        let task_ids: Vec<&str> = task_ids.iter().map(|s| s.as_str()).collect();
        let plans = self.inner.get_plans_internal(
            task_ids,
            task_graph,
            configurations.as_deref().map(|c| &c.inner),
            &custom_hasher_task_ids(options),
        )?;
        Ok(External::new(plans))
    }

    /// `getPlansReference`, with each task that fails to plan kept for
    /// `hashPlansSettled` to report instead of failing the rest
    #[napi(ts_return_type = "ExternalObject<Record<string, Array<HashInstruction>>>")]
    pub fn get_plans_reference_settled(
        &self,
        task_ids: Vec<String>,
        #[napi(ts_arg_type = "ExternalObject<TaskGraph>")] task_graph: &External<CoreTaskGraph>,
        configurations: Option<ClassInstance<'_, UltracacheConfigurations>>,
        options: Option<UltracacheEligibilityOptions>,
    ) -> External<HashPlans> {
        let task_ids: Vec<&str> = task_ids.iter().map(|s| s.as_str()).collect();
        External::new(self.inner.get_plans_settled(
            task_ids,
            task_graph,
            configurations.as_deref().map(|c| &c.inner),
            &custom_hasher_task_ids(options),
        ))
    }
}

/// A graph converted once, for `getPlansReference`. Its structure must not
/// change afterwards, as `pruneTaskGraph` already assumes.
#[napi(ts_return_type = "ExternalObject<TaskGraph>")]
pub fn task_graph_reference(task_graph: TaskGraph) -> External<CoreTaskGraph> {
    External::new(task_graph.into())
}

fn custom_hasher_task_ids(options: Option<UltracacheEligibilityOptions>) -> Vec<String> {
    options
        .and_then(|options| options.custom_hasher_task_ids)
        .unwrap_or_default()
}
