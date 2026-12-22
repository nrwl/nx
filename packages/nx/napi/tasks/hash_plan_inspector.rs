use std::collections::HashMap;
use std::sync::Arc;

use napi::bindgen_prelude::External;
use nx_core::tasks::hashing::hash_plan_inspector as core;
use nx_core::tasks::types::HashPlans;
use nx_core::types::FileData;
use nx_core::workspace::ignored_index::IgnoredIndexReader;

use crate::tasks::task_hasher::HashInputs;

#[napi]
pub struct HashPlanInspector {
    inner: core::HashPlanInspector,
}

#[napi]
impl HashPlanInspector {
    #[napi(constructor)]
    pub fn new(
        #[napi(ts_arg_type = "ExternalObject<Array<FileData>>")] all_workspace_files: &External<
            Arc<Vec<FileData>>,
        >,
        #[napi(ts_arg_type = "ExternalObject<Record<string, Array<FileData>>>")]
        project_file_map: &External<Arc<HashMap<String, Vec<FileData>>>>,
        #[napi(ts_arg_type = "ExternalObject<IgnoredIndexReader>")] ignored_index: &External<
            Arc<IgnoredIndexReader>,
        >,
        workspace_root: String,
    ) -> Self {
        Self {
            inner: core::HashPlanInspector::new(
                all_workspace_files,
                project_file_map,
                ignored_index,
                workspace_root,
            ),
        }
    }

    /// @deprecated Use `inspectInputs()` instead for structured output.
    #[napi(ts_return_type = "Record<string, string[]>")]
    pub fn inspect(
        &self,
        #[napi(ts_arg_type = "ExternalObject<Record<string, Array<HashInstruction>>>")]
        hash_plans: &External<HashPlans>,
    ) -> anyhow::Result<HashMap<String, Vec<String>>> {
        self.inner.inspect(hash_plans)
    }

    /// Like `inspect()` but returns structured `HashInputs` objects instead of flat strings.
    /// Each `HashInstruction` is categorized into the appropriate bucket (files, runtime,
    /// environment, depOutputs, external). TsConfiguration is resolved to the root tsconfig
    /// file path. JsonFileSet is resolved to the matched JSON file paths (field/excludeField
    /// filters only affect hashing, not which files are reported as inputs).
    /// ProjectConfiguration is skipped for now. Cwd is skipped as it's ambient.
    #[napi(ts_return_type = "Record<string, HashInputs>")]
    pub fn inspect_inputs(
        &self,
        #[napi(ts_arg_type = "ExternalObject<Record<string, Array<HashInstruction>>>")]
        hash_plans: &External<HashPlans>,
    ) -> anyhow::Result<HashMap<String, HashInputs>> {
        Ok(self
            .inner
            .inspect_inputs(hash_plans)?
            .into_iter()
            .map(|(task_id, inputs)| (task_id, inputs.into()))
            .collect())
    }
}
