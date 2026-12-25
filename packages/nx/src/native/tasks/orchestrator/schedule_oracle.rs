use super::*;

/// Answers the schedule from what the host reported up front
pub struct StaticOracle<'a> {
    pub graph: &'a IndexedTaskGraph,
    pub project_graph: &'a HashingProjectGraph,
    pub statics: &'a PerTask<TaskStatic>,
    /// Readiness of a producer outside the task graph
    pub readiness_elsewhere: &'a dyn Fn(&str) -> Option<TaskReadiness>,
    pub holds: &'a mut Vec<String>,
    pub outside_holds: &'a mut Vec<String>,
}

impl StaticOracle<'_> {
    fn of(&self, task: &Task) -> &TaskStatic {
        &self.statics[self.graph.idx(&task.id).expect("task in graph")]
    }
}

impl ScheduleOracle for StaticOracle<'_> {
    fn executor_name(&mut self, task: &Task) -> anyhow::Result<Option<String>> {
        let name = self
            .project_graph
            .executor_name(task)
            .map_err(|e| anyhow!(e))?;
        Ok(name.map(str::to_string))
    }

    fn batch_executor_info(&mut self, task: &Task) -> anyhow::Result<BatchExecutorInfo> {
        let (has_batch_implementation, prefer_batch) =
            self.of(task).batch_info.clone().map_err(|e| anyhow!(e))?;
        Ok(BatchExecutorInfo {
            has_batch_implementation,
            prefer_batch,
        })
    }

    fn has_ready_when_config(&mut self, task: &Task) -> anyhow::Result<bool> {
        Ok(self.of(task).has_ready_when_config)
    }

    fn readiness_elsewhere(&mut self, producer_id: &str) -> anyhow::Result<Option<TaskReadiness>> {
        Ok((self.readiness_elsewhere)(producer_id))
    }

    fn on_readiness_hold(&mut self, producer_id: &str) -> anyhow::Result<()> {
        self.holds.push(producer_id.to_string());
        Ok(())
    }

    fn on_outside_hold(&mut self, producer_id: &str) -> anyhow::Result<()> {
        self.outside_holds.push(producer_id.to_string());
        Ok(())
    }
}
