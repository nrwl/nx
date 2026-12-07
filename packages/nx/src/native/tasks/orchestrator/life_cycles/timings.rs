//! Port of `TaskTimingsLifeCycle`, which `NX_PERF_LOGGING` turns on

use std::collections::HashMap;

use super::{EndedTask, LifeCycle, NativeCommandEnd, NativeLifeCycleWrite, truthy};
use crate::native::tasks::js_value::{JsObject, JsValue};
use crate::native::tasks::orchestrator::graph::OrchestratorTask as Task;

#[derive(Default)]
pub(super) struct Timings {
    /// Each task's start and end, by when it first started
    timings: Vec<(String, f64, Option<f64>)>,
    index: HashMap<String, usize>,
}

impl Timings {
    fn timing(&mut self, id: &str, now: f64) -> &mut (String, f64, Option<f64>) {
        let i = *self.index.entry(id.into()).or_insert_with(|| {
            self.timings.push((id.into(), now, None));
            self.timings.len() - 1
        });
        &mut self.timings[i]
    }
}

impl LifeCycle for Timings {
    fn start_tasks(&mut self, tasks: &[&Task], _group_id: usize, now: f64) {
        for t in tasks {
            let timing = self.timing(&t.id, now);
            (timing.1, timing.2) = (now, None);
        }
    }

    fn end_tasks(&mut self, results: &[EndedTask], _group_id: usize, now: f64) {
        for r in results {
            let timing = self.timing(&r.task.id, now);
            if let Some(start) = truthy(r.start_time) {
                timing.1 = start;
            }
            timing.2 = Some(truthy(r.end_time).unwrap_or(now));
        }
    }

    fn end_command(&mut self, _now: f64, out: &mut NativeCommandEnd) -> Result<(), String> {
        let mut timings = JsObject::default();
        for (id, start, end) in &self.timings {
            let took = truthy(*end).map_or(JsValue::Null, |end| JsValue::Number(end - start));
            timings.set(id, took);
        }
        out.writes.push(NativeLifeCycleWrite {
            text: format!(
                "Task Execution Timings:\n{}\n",
                JsValue::Object(timings).stringify_pretty()
            ),
            stderr: false,
        });
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::super::run_information::tests::task;
    use super::*;
    use crate::native::tasks::orchestrator::host::TaskStatus;

    #[test]
    fn prints_each_task_s_time_as_task_timings_does() {
        let mut timings = Timings::default();
        let (a, b) = (task("a:build"), task("b:build"));
        timings.start_tasks(&[&a, &b], 0, 1_000.0);
        let ended = |task, start_time, end_time| EndedTask {
            task,
            status: TaskStatus::Success,
            code: 0,
            hash: None,
            start_time,
            end_time,
            terminal_output: None,
        };
        timings.end_tasks(&[ended(&b, Some(1_500.0), None)], 0, 2_000.0);
        timings.end_tasks(&[ended(&a, None, Some(4_000.0))], 0, 5_000.0);
        let mut out = NativeCommandEnd::default();
        timings.end_command(0.0, &mut out).unwrap();
        assert_eq!(
            out.writes[0].text,
            "Task Execution Timings:\n{\n  \"a:build\": 3000,\n  \"b:build\": 500\n}\n"
        );
    }

    #[test]
    fn prints_null_for_a_task_that_never_ended() {
        let mut timings = Timings::default();
        timings.start_tasks(&[&task("a:serve")], 0, 1_000.0);
        let mut out = NativeCommandEnd::default();
        timings.end_command(0.0, &mut out).unwrap();
        assert_eq!(
            out.writes[0].text,
            "Task Execution Timings:\n{\n  \"a:serve\": null\n}\n"
        );
    }
}
