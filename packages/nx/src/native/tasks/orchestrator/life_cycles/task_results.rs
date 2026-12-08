//! Port of `TaskResultsLifeCycle`: each task's last result, in the order each
//! task first ended.

use std::collections::HashMap;

use super::{EndedTask, LifeCycle};
use crate::native::tasks::orchestrator::host::OrchestratorTaskResult;

#[derive(Default)]
pub(super) struct TaskResults {
    results: Vec<OrchestratorTaskResult>,
    index: HashMap<String, usize>,
}

impl TaskResults {
    pub(super) fn take(&mut self) -> Vec<OrchestratorTaskResult> {
        self.index.clear();
        std::mem::take(&mut self.results)
    }
}

impl LifeCycle for TaskResults {
    fn end_tasks(&mut self, results: &[EndedTask], _group_id: usize, _now: f64) {
        for r in results {
            let result = OrchestratorTaskResult {
                task_id: r.task.id.clone(),
                status: r.status.as_str().into(),
                code: r.code,
                terminal_output: r.terminal_output.map(str::to_string),
            };
            match self.index.get(&r.task.id) {
                Some(&i) => self.results[i] = result,
                None => {
                    self.index.insert(r.task.id.clone(), self.results.len());
                    self.results.push(result);
                }
            }
        }
    }

    fn task_results(&mut self) -> Option<&mut TaskResults> {
        Some(self)
    }
}

#[cfg(test)]
mod tests {
    use super::super::run_information::tests::task;
    use super::*;
    use crate::native::tasks::orchestrator::host::TaskStatus;

    #[test]
    fn keeps_each_task_s_last_result_where_it_first_ended() {
        let (a, b) = (task("a:build"), task("b:build"));
        let ended = |task, status, terminal_output| EndedTask {
            task,
            status,
            code: 0,
            hash: None,
            start_time: None,
            end_time: None,
            terminal_output,
        };
        let mut results = TaskResults::default();
        results.end_tasks(&[ended(&a, TaskStatus::Failure, Some("first"))], 0, 0.0);
        results.end_tasks(
            &[
                ended(&b, TaskStatus::Success, None),
                ended(&a, TaskStatus::Success, Some("again")),
            ],
            0,
            0.0,
        );
        let taken = results.take();
        let got: Vec<_> = taken
            .iter()
            .map(|r| {
                (
                    r.task_id.as_str(),
                    r.status.as_str(),
                    r.terminal_output.as_deref(),
                )
            })
            .collect();
        assert_eq!(
            got,
            [
                ("a:build", "success", Some("again")),
                ("b:build", "success", None)
            ]
        );
        assert!(results.take().is_empty());
    }
}
