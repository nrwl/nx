//! Port of `TaskTelemetryLifeCycle`'s counts. JS keeps its marks and measure,
//! which the perf observer turns into the telemetry event.

use std::collections::HashSet;

use super::{EndedTask, LifeCycle, NativeCommandEnd, NativeTaskCounts};

#[derive(Default)]
pub(super) struct Telemetry {
    task_count: u32,
    cached_task_count: u32,
    projects: HashSet<String>,
}

impl LifeCycle for Telemetry {
    fn end_tasks(&mut self, results: &[EndedTask], _group_id: usize, _now: f64) {
        for r in results {
            self.task_count += 1;
            self.projects.insert(r.task.project.clone());
            if r.status.is_cache_hit() {
                self.cached_task_count += 1;
            }
        }
    }

    fn end_command(&mut self, _now: f64, out: &mut NativeCommandEnd) -> Result<(), String> {
        out.telemetry = Some(NativeTaskCounts {
            task_count: self.task_count,
            cached_task_count: self.cached_task_count,
            project_count: self.projects.len() as u32,
            ended_at: std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map_or(0.0, |d| d.as_secs_f64() * 1000.0),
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
    fn counts_tasks_cache_hits_and_projects_as_task_telemetry_does() {
        let mut telemetry = Telemetry::default();
        let (a, a_test, b) = (task("a:build"), task("a:test"), task("b:build"));
        let ended = |task, status| EndedTask {
            task,
            status,
            code: 0,
            hash: None,
            start_time: None,
            end_time: None,
        };
        telemetry.end_tasks(
            &[
                ended(&a, TaskStatus::LocalCacheKeptExisting),
                ended(&a_test, TaskStatus::Success),
            ],
            0,
            0.0,
        );
        telemetry.end_tasks(&[ended(&b, TaskStatus::RemoteCache)], 0, 0.0);
        let before = super::super::now_ms();
        let mut out = NativeCommandEnd::default();
        telemetry.end_command(0.0, &mut out).unwrap();
        let counts = out.telemetry.unwrap();
        assert_eq!(
            (
                counts.task_count,
                counts.cached_task_count,
                counts.project_count
            ),
            (3, 2, 2)
        );
        // Stamped at its turn, not with the command's end
        assert!(counts.ended_at >= before, "{}", counts.ended_at);
    }
}
