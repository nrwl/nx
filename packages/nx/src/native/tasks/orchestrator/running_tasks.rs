use super::*;

/// The `running_tasks` table, through which nx processes share continuous tasks
pub trait RunningTasks {
    /// Those of `ids` a live process has claimed
    fn running(&self, ids: &[String]) -> anyhow::Result<Vec<String>>;
    fn claim(&self, id: &str) -> anyhow::Result<()>;
    /// A no-op unless this process holds the claim
    fn release(&self, id: &str) -> anyhow::Result<()>;
    fn readiness(&self, id: &str) -> anyhow::Result<Option<TaskReadiness>>;
    fn publish(&self, id: &str, status: TaskReadiness, url: Option<&str>) -> anyhow::Result<()>;
    fn ready_url(&self, id: &str) -> anyhow::Result<Option<String>>;
}

impl RunningTasks for RefCell<RunningTasksService> {
    fn running(&self, ids: &[String]) -> anyhow::Result<Vec<String>> {
        self.borrow_mut().get_running_tasks(ids.to_vec())
    }
    fn claim(&self, id: &str) -> anyhow::Result<()> {
        self.borrow_mut().add_running_task(id.to_string())
    }
    fn release(&self, id: &str) -> anyhow::Result<()> {
        self.borrow().remove_running_task(id.to_string())
    }
    fn readiness(&self, id: &str) -> anyhow::Result<Option<TaskReadiness>> {
        self.borrow().get_task_readiness(id.to_string())
    }
    fn publish(&self, id: &str, status: TaskReadiness, url: Option<&str>) -> anyhow::Result<()> {
        self.borrow()
            .set_task_readiness(id.to_string(), status, url.map(str::to_string))
    }
    fn ready_url(&self, id: &str) -> anyhow::Result<Option<String>> {
        self.borrow().get_task_ready_url(id.to_string())
    }
}
