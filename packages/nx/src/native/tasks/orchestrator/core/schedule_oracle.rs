use super::*;

/// Answers the schedule from what the host reported up front
pub(super) struct StaticOracle<'a> {
    pub(super) graph: &'a IndexedTaskGraph,
    pub(super) statics: &'a [TaskStatic],
    pub(super) rows: Option<&'a dyn TaskRows>,
    pub(super) holds: &'a mut Vec<String>,
}

impl StaticOracle<'_> {
    fn of(&self, task: &OrchestratorTask) -> &TaskStatic {
        &self.statics[self.graph.idx(&task.id).expect("task in graph")]
    }
}

impl ScheduleOracle for StaticOracle<'_> {
    fn executor_name(&mut self, task: &OrchestratorTask) -> anyhow::Result<Option<String>> {
        self.of(task).executor_name.clone().map_err(|e| anyhow!(e))
    }

    fn batch_executor_info(
        &mut self,
        task: &OrchestratorTask,
    ) -> anyhow::Result<BatchExecutorInfo> {
        let (has_batch_implementation, prefer_batch) =
            self.of(task).batch_info.clone().map_err(|e| anyhow!(e))?;
        Ok(BatchExecutorInfo {
            has_batch_implementation,
            prefer_batch,
        })
    }

    fn has_ready_when_config(&mut self, task: &OrchestratorTask) -> anyhow::Result<bool> {
        Ok(self.of(task).has_ready_when_config)
    }

    fn readiness_elsewhere(&mut self, producer_id: &str) -> anyhow::Result<Option<TaskReadiness>> {
        Ok(self
            .rows
            .and_then(|rows| rows.readiness(producer_id).ok().flatten()))
    }

    fn on_readiness_hold(&mut self, producer_id: &str) -> anyhow::Result<()> {
        self.holds.push(producer_id.to_string());
        Ok(())
    }
}
