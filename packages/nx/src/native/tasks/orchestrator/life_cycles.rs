//! The life cycles the native orchestrator calls itself. JS's composite holds
//! them as one `NativeLifeCycles`, right after the runner's own life cycle;
//! the orchestrator thread feeds them every task.

mod history;
mod performance;
mod profiling;
mod run_information;
mod task_results;
mod telemetry;
mod timings;

use std::sync::{Arc, Mutex, MutexGuard};

use napi::bindgen_prelude::External;
use napi_derive::napi;

use super::graph::IndexedTaskGraph;
use super::host::TaskStatus;
use crate::native::db::connection::NxDbConnection;
use crate::native::tasks::orchestrator::graph::OrchestratorTask as Task;
use crate::native::tasks::task_history::NxTaskHistory;
pub use performance::{NativePerformanceEnv, NativePerformanceSummary, NativeTaskDurationRow};

/// A task's result, with the times its JS `Task` carries when `endTasks` runs
pub struct EndedTask<'a> {
    pub task: &'a Task,
    pub status: TaskStatus,
    pub code: i32,
    pub hash: Option<&'a str>,
    pub start_time: Option<f64>,
    pub end_time: Option<f64>,
    pub terminal_output: Option<&'a str>,
}

/// Text for JS to write, in order
#[napi(object)]
#[derive(Debug, Clone, PartialEq)]
pub struct NativeLifeCycleWrite {
    pub text: String,
    pub stderr: bool,
}

/// What `TaskTelemetryLifeCycle` counts, for JS's `task-execution` measure
#[napi(object)]
#[derive(Debug, Clone, PartialEq)]
pub struct NativeTaskCounts {
    pub task_count: u32,
    pub cached_task_count: u32,
    pub project_count: u32,
    /// Milliseconds from telemetry's turn to `endCommand`'s return, on a
    /// monotonic clock: `task-execution` ends at the turn
    pub since_turn: f64,
}

/// What `endCommand` wrote before a life cycle threw, and what it threw
#[napi(object)]
#[derive(Default)]
pub struct NativeCommandEnd {
    pub writes: Vec<NativeLifeCycleWrite>,
    /// Set once the telemetry life cycle's turn comes
    pub telemetry: Option<NativeTaskCounts>,
    /// The flaky tasks' targets, once the history's turn comes
    pub flaky_tasks: Option<Vec<String>>,
    pub error: Option<String>,
}

trait LifeCycle: Send {
    fn start_command(&mut self, _now: f64) {}
    fn end_command(&mut self, _now: f64, _out: &mut NativeCommandEnd) -> Result<(), String> {
        Ok(())
    }
    fn start_run(&mut self, _graph: &Arc<IndexedTaskGraph>, _parallel: usize) {}
    fn start_tasks(&mut self, _tasks: &[&Task], _group_id: usize, _now: f64) {}
    fn end_tasks(&mut self, _results: &[EndedTask], _group_id: usize, _now: f64) {}
    fn register_running_batch(&mut self, _task_ids: &[String]) {}
    fn set_task_ready(&mut self, _task_id: &str, _now: f64) {}
    /// The orchestrator hashed from `start` to `end`
    fn hashed(&mut self, _start: f64, _end: f64) {}
    fn performance(&self) -> Option<&performance::Performance> {
        None
    }
    fn task_results(&mut self) -> Option<&mut task_results::TaskResults> {
        None
    }
}

#[napi(object)]
pub struct NativeLifeCyclesOptions {
    /// Where `run.json` goes, and the command it records
    pub run_information_path: String,
    pub command: String,
    /// `NX_VERBOSE_LOGGING`: a failed `run.json` write is printed
    pub verbose: bool,
    /// `NX_PERF_LOGGING`: task timings are printed at the end
    pub timings: bool,
    /// `NX_PROFILE`, resolved: where the trace is written
    pub profile_file: Option<String>,
}

/// The set, shared by JS's thread and the orchestrator's
#[derive(Clone)]
pub struct LifeCycles(Arc<Mutex<Vec<Box<dyn LifeCycle>>>>);

impl std::fmt::Debug for LifeCycles {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("LifeCycles").finish_non_exhaustive()
    }
}

impl LifeCycles {
    fn lock(&self) -> MutexGuard<'_, Vec<Box<dyn LifeCycle>>> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn start_run(&self, graph: &Arc<IndexedTaskGraph>, parallel: usize) {
        for l in self.lock().iter_mut() {
            l.start_run(graph, parallel);
        }
    }

    pub fn register_running_batch(&self, task_ids: &[String]) {
        for l in self.lock().iter_mut() {
            l.register_running_batch(task_ids);
        }
    }

    pub fn set_task_ready(&self, task_id: &str) {
        let now = now_ms();
        for l in self.lock().iter_mut() {
            l.set_task_ready(task_id, now);
        }
    }

    pub fn hashed(&self, start: f64, end: f64) {
        for l in self.lock().iter_mut() {
            l.hashed(start, end);
        }
    }

    pub fn start_tasks(&self, tasks: &[&Task], group_id: usize, now: f64) {
        for l in self.lock().iter_mut() {
            l.start_tasks(tasks, group_id, now);
        }
    }

    pub fn end_tasks(&self, results: &[EndedTask], group_id: usize, now: f64) {
        for l in self.lock().iter_mut() {
            l.end_tasks(results, group_id, now);
        }
    }
}

#[napi]
pub struct NativeLifeCycles {
    pub(super) set: LifeCycles,
}

#[napi]
impl NativeLifeCycles {
    #[napi(constructor)]
    pub fn new(
        options: NativeLifeCyclesOptions,
        #[napi(ts_arg_type = "ExternalObject<NxDbConnection> | null")] history_db: Option<
            &External<Arc<Mutex<NxDbConnection>>>,
        >,
    ) -> Self {
        let mut set: Vec<Box<dyn LifeCycle>> =
            vec![Box::new(run_information::RunInformation::new(
                options.command,
                options.run_information_path.into(),
                options.verbose,
            ))];
        if options.timings {
            set.push(Box::new(timings::Timings::default()));
        }
        if let Some(file) = options.profile_file {
            set.push(Box::new(profiling::Profiling::new(file.into())));
        }
        set.push(Box::new(performance::Performance::default()));
        set.push(Box::new(telemetry::Telemetry::default()));
        if let Some(history) = history_db.and_then(|db| NxTaskHistory::new(db).ok()) {
            set.push(Box::new(history::History::new(history)));
        }
        Self {
            set: LifeCycles(Arc::new(Mutex::new(set))),
        }
    }

    #[napi]
    pub fn start_command(&self) {
        let now = now_ms();
        for l in self.set.lock().iter_mut() {
            l.start_command(now);
        }
    }

    /// `PerformanceAnalysis.summary()`, or none when no discrete task has times
    #[napi]
    pub fn performance_summary(
        &self,
        env: NativePerformanceEnv,
    ) -> Option<NativePerformanceSummary> {
        self.set
            .lock()
            .iter()
            .find_map(|l| l.performance())
            .and_then(|p| p.summary(&env))
    }

    /// Keeps each task's result from now on, for `takeTaskResults`
    #[napi]
    pub fn collect_task_results(&self) {
        let mut set = self.set.lock();
        if !set.iter_mut().any(|l| l.task_results().is_some()) {
            set.push(Box::new(task_results::TaskResults::default()));
        }
    }

    /// Each task's last result, handed over once
    #[napi]
    pub fn take_task_results(
        &self,
    ) -> Vec<crate::native::tasks::orchestrator::napi::NativeTaskResult> {
        self.set
            .lock()
            .iter_mut()
            .find_map(|l| l.task_results())
            .map(|r| r.take())
            .unwrap_or_default()
    }

    /// Stops at the first life cycle that throws, as JS's composite does
    #[napi]
    pub fn end_command(&self) -> NativeCommandEnd {
        let now = now_ms();
        let mut end = NativeCommandEnd::default();
        let mut telemetry_turn = None;
        for l in self.set.lock().iter_mut() {
            let turn = std::time::Instant::now();
            let counted = end.telemetry.is_some();
            let result = l.end_command(now, &mut end);
            if !counted && end.telemetry.is_some() {
                telemetry_turn = Some(turn);
            }
            if let Err(e) = result {
                end.error = Some(e);
                break;
            }
        }
        if let (Some(counts), Some(turn)) = (end.telemetry.as_mut(), telemetry_turn) {
            counts.since_turn = turn.elapsed().as_secs_f64() * 1000.0;
        }
        end
    }
}

pub fn now_ms() -> f64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0.0, |d| d.as_millis() as f64)
}

/// A time JS tests for truth, as `if (task.startTime)` does
fn truthy(time: Option<f64>) -> Option<f64> {
    time.filter(|t| *t != 0.0 && !t.is_nan())
}

/// `new Date(ms).toISOString()`, for years 0 to 9999
fn iso_string(ms: f64) -> String {
    let ms = ms.trunc() as i64;
    let (days, time) = (ms.div_euclid(86_400_000), ms.rem_euclid(86_400_000));
    // Howard Hinnant's civil_from_days
    let z = days + 719_468;
    let (era, doe) = (z.div_euclid(146_097), z.rem_euclid(146_097));
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{:03}Z",
        time / 3_600_000,
        time / 60_000 % 60,
        time / 1000 % 60,
        time % 1000
    )
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;

    /// Records the hooks the orchestrator calls, by name
    struct Heard(Arc<Mutex<Vec<String>>>);

    impl LifeCycle for Heard {
        fn start_run(&mut self, _graph: &Arc<IndexedTaskGraph>, parallel: usize) {
            self.0.lock().unwrap().push(format!("start_run {parallel}"));
        }
        fn register_running_batch(&mut self, task_ids: &[String]) {
            self.0
                .lock()
                .unwrap()
                .push(format!("batch {}", task_ids.join(",")));
        }
        fn set_task_ready(&mut self, task_id: &str, _now: f64) {
            self.0.lock().unwrap().push(format!("ready {task_id}"));
        }
        fn hashed(&mut self, _start: f64, _end: f64) {
            self.0.lock().unwrap().push("hashed".into());
        }
    }

    pub(crate) fn hearing() -> (LifeCycles, Arc<Mutex<Vec<String>>>) {
        let heard = Arc::new(Mutex::new(vec![]));
        let set: Vec<Box<dyn LifeCycle>> = vec![Box::new(Heard(heard.clone()))];
        (LifeCycles(Arc::new(Mutex::new(set))), heard)
    }

    pub(crate) fn iso(ms: f64) -> String {
        iso_string(ms)
    }

    struct Throws(&'static str);

    impl LifeCycle for Throws {
        fn end_command(&mut self, _now: f64, out: &mut NativeCommandEnd) -> Result<(), String> {
            out.writes.push(NativeLifeCycleWrite {
                text: self.0.into(),
                stderr: false,
            });
            Err(format!("{} threw", self.0))
        }
    }

    #[test]
    fn end_command_stops_at_the_first_life_cycle_that_throws() {
        let life_cycles = NativeLifeCycles {
            set: LifeCycles(Arc::new(Mutex::new(vec![
                Box::new(Throws("first")),
                Box::new(Throws("second")),
            ]))),
        };
        let end = life_cycles.end_command();
        assert_eq!(end.error.as_deref(), Some("first threw"));
        let written: Vec<&str> = end.writes.iter().map(|w| w.text.as_str()).collect();
        assert_eq!(written, ["first"]);
    }

    struct Sleeps;

    impl LifeCycle for Sleeps {
        fn end_command(&mut self, _now: f64, _out: &mut NativeCommandEnd) -> Result<(), String> {
            std::thread::sleep(std::time::Duration::from_millis(50));
            Ok(())
        }
    }

    #[test]
    fn telemetry_s_measure_ends_at_its_turn_not_at_the_command_s_end() {
        let since_turn = |set: Vec<Box<dyn LifeCycle>>| {
            let life_cycles = NativeLifeCycles {
                set: LifeCycles(Arc::new(Mutex::new(set))),
            };
            life_cycles.end_command().telemetry.unwrap().since_turn
        };
        let before = since_turn(vec![
            Box::new(Sleeps),
            Box::new(telemetry::Telemetry::default()),
        ]);
        let after = since_turn(vec![
            Box::new(telemetry::Telemetry::default()),
            Box::new(Sleeps),
        ]);
        assert!(before < 50.0, "{before}");
        assert!(after >= 50.0, "{after}");
    }

    #[test]
    fn writes_times_as_to_iso_string_does() {
        assert_eq!(iso_string(0.0), "1970-01-01T00:00:00.000Z");
        assert_eq!(iso_string(951_782_400_000.0), "2000-02-29T00:00:00.000Z");
        assert_eq!(iso_string(1_796_522_221_123.9), "2026-12-06T01:57:01.123Z");
        assert_eq!(iso_string(-1.0), "1969-12-31T23:59:59.999Z");
    }
}
