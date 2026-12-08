//! Port of `PerformanceLifeCycle` and `PerformanceAnalysis`: the run's
//! critical path and where the rest of its time went. JS formats the report.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use napi_derive::napi;

use super::{EndedTask, LifeCycle};
use crate::native::tasks::orchestrator::graph::IndexedTaskGraph;
use crate::native::tasks::orchestrator::host::TaskStatus;

/// Gap (ms) still counted as the same pre-dispatch hashing phase
const PRE_DISPATCH_HASH_GAP: f64 = 1000.0;
/// A critical-path task shorter than this fraction of the path is noise
const CRITICAL_PATH_TOP_MIN_FRACTION: f64 = 0.2;
/// `performance-report.ts`' `MEANINGFUL_OVERHEAD`
const MEANINGFUL_OVERHEAD: f64 = 1000.0;

#[derive(Default, Clone, Copy)]
struct Timing {
    start: Option<f64>,
    end: Option<f64>,
    ready: Option<f64>,
    continuous: bool,
}

/// What JS knows of the run's environment, which the summary reads
#[napi(object)]
#[cfg_attr(test, derive(serde::Deserialize), serde(rename_all = "camelCase"))]
pub struct PerformanceEnv {
    /// The `hash*` measures JS made, as absolute `[start, end]` epoch ms
    pub hash_windows: Vec<Vec<f64>>,
    pub skip_nx_cache: bool,
    pub remote_cache_enabled: bool,
    pub cloud_opted_out: bool,
    pub is_ci: bool,
    pub distributing: bool,
    pub cores: f64,
}

#[napi(object)]
#[derive(Debug, Clone, PartialEq)]
#[cfg_attr(test, derive(serde::Deserialize), serde(rename_all = "camelCase"))]
pub struct TaskDurationRow {
    pub id: String,
    pub duration: f64,
}

/// JS's `PerformanceSummary`, from `performance-analysis.ts`
#[napi(object)]
#[derive(Debug, Clone, PartialEq)]
#[cfg_attr(test, derive(serde::Deserialize), serde(rename_all = "camelCase"))]
pub struct PerformanceSummary {
    pub run_duration: f64,
    pub critical_path_duration: f64,
    pub critical_path_task_count: u32,
    pub critical_path_top: Vec<TaskDurationRow>,
    pub failed_tasks: Vec<String>,
    pub overhead: f64,
    pub recoverable_by_parallel: f64,
    pub recoverable_by_machines: f64,
    pub coordinator_overhead: f64,
    pub parallel: f64,
    pub cores: f64,
    #[napi(js_name = "isCI")]
    #[cfg_attr(test, serde(rename = "isCI"))]
    pub is_ci: bool,
    pub can_distribute: bool,
    pub distributing: bool,
    pub coordinator_dominated: bool,
    pub cache_hits: u32,
    pub cacheable_count: u32,
    pub cache_skipped: bool,
    pub remote_cache_enabled: bool,
    pub cloud_opted_out: bool,
}

#[derive(Default)]
pub(super) struct Performance {
    graph: Option<Arc<IndexedTaskGraph>>,
    /// In the order JS's `Map` holds them
    timings: Vec<(String, Timing)>,
    index: HashMap<String, usize>,
    statuses: HashMap<String, TaskStatus>,
    /// Each task's whole batch, itself included
    batch_siblings: HashMap<String, Arc<[String]>>,
    parallel: usize,
    /// Hashing the orchestrator did, as absolute `[start, end]`
    hash_windows: Vec<(f64, f64)>,
}

impl Performance {
    fn entry(&mut self, id: &str, continuous: bool) -> &mut Timing {
        let i = *self.index.entry(id.to_string()).or_insert_with(|| {
            self.timings.push((
                id.to_string(),
                Timing {
                    continuous,
                    ..Timing::default()
                },
            ));
            self.timings.len() - 1
        });
        &mut self.timings[i].1
    }

    fn timing(&self, id: &str) -> Option<&Timing> {
        self.index.get(id).map(|&i| &self.timings[i].1)
    }

    fn continuous(&self, id: &str) -> bool {
        self.graph
            .as_ref()
            .and_then(|g| g.idx(id).map(|t| g.tasks[t].is_continuous()))
            .unwrap_or(false)
    }

    pub(super) fn summary(&self, env: &PerformanceEnv) -> Option<PerformanceSummary> {
        let empty = IndexedTaskGraph::default();
        let graph = self.graph.as_deref().unwrap_or(&empty);
        Analysis { perf: self, graph }.summary(env)
    }
}

impl LifeCycle for Performance {
    fn start_run(&mut self, graph: &Arc<IndexedTaskGraph>, parallel: usize) {
        self.graph = Some(graph.clone());
        self.parallel = parallel;
    }

    fn register_running_batch(&mut self, task_ids: &[String]) {
        let batch: Arc<[String]> = task_ids.into();
        for id in task_ids {
            self.batch_siblings.insert(id.clone(), batch.clone());
        }
    }

    fn set_task_ready(&mut self, task_id: &str, now: f64) {
        let continuous = self.continuous(task_id);
        let entry = self.entry(task_id, continuous);
        // Each waiter polling a shared producer reports Ready; the first counts
        if entry.ready.is_none() {
            entry.ready = Some(now);
        }
    }

    fn hashed(&mut self, start: f64, end: f64) {
        self.hash_windows.push((start, end));
    }

    fn end_tasks(&mut self, results: &[EndedTask], _group_id: usize, _now: f64) {
        for r in results {
            let entry = self.entry(&r.task.id, r.task.is_continuous());
            if r.start_time.is_some() {
                entry.start = r.start_time;
            }
            if r.end_time.is_some() {
                entry.end = r.end_time;
            }
            self.statuses.insert(r.task.id.clone(), r.status);
        }
    }

    fn performance(&self) -> Option<&Performance> {
        Some(self)
    }
}

struct TimedTask<'a> {
    id: &'a str,
    start: f64,
    end: f64,
    non_parallel: bool,
}

struct Timespan {
    start: f64,
    end: f64,
    occ: usize,
    waiting: usize,
    non_parallel: usize,
}

struct Finish<'a> {
    durations: &'a [(&'a str, f64)],
    duration: HashMap<&'a str, f64>,
    memo: HashMap<&'a str, f64>,
    pred: HashMap<&'a str, Option<&'a str>>,
    visiting: HashSet<&'a str>,
}

struct Analysis<'a> {
    perf: &'a Performance,
    graph: &'a IndexedTaskGraph,
}

impl<'a> Analysis<'a> {
    fn deps(&self, id: &str) -> &'a [crate::native::tasks::types::TaskGraphEdge] {
        self.graph.idx(id).map_or(&[], |t| &self.graph.deps[t])
    }

    fn continuous_deps(&self, id: &str) -> &'a [crate::native::tasks::types::TaskGraphEdge] {
        self.graph
            .idx(id)
            .map_or(&[], |t| &self.graph.continuous_deps[t])
    }

    /// The other tasks in `id`'s batch, in the batch's order
    fn siblings(&self, id: &'a str) -> impl Iterator<Item = &'a String> + 'a {
        let batch: &'a [String] = self.perf.batch_siblings.get(id).map_or(&[], |b| b);
        batch.iter().filter(move |s| *s != id)
    }

    fn timed(&self) -> Vec<TimedTask<'a>> {
        let perf: &'a Performance = self.perf;
        perf.timings
            .iter()
            .filter_map(|(id, t)| match (t.continuous, t.start, t.end) {
                (false, Some(start), Some(end)) => Some(TimedTask {
                    id,
                    start,
                    end,
                    // A parallelism:false task occupies the whole pool
                    non_parallel: self
                        .graph
                        .idx(id)
                        .is_some_and(|t| !self.graph.tasks[t].is_parallel()),
                }),
                _ => None,
            })
            .collect()
    }

    /// Dependencies plus earlier batch siblings that finished before `id` started
    fn predecessors(&self, id: &'a str, ctx: &Finish<'a>) -> Vec<&'a str> {
        let start = self
            .perf
            .timing(id)
            .and_then(|t| t.start)
            .unwrap_or(f64::INFINITY);
        let deps = self
            .deps(id)
            .iter()
            .filter(|d| ctx.duration.contains_key(d.id.as_str()))
            .map(|d| d.id.as_str());
        let siblings = self.siblings(id).filter(|s| {
            let end = self.perf.timing(s).and_then(|t| t.end);
            ctx.duration.contains_key(s.as_str()) && end.is_some_and(|e| e <= start)
        });
        deps.chain(siblings.map(String::as_str)).collect()
    }

    /// Longest finish of any chain reaching `id`, memoized. Walks its own
    /// stack, so a deep chain cannot overflow the thread's.
    fn finish_estimate(&self, id: &'a str, ctx: &mut Finish<'a>) -> f64 {
        struct Frame<'a> {
            id: &'a str,
            preds: Vec<&'a str>,
            next: usize,
            best: f64,
            best_pred: Option<&'a str>,
            best_dur: f64,
        }
        let known = |ctx: &Finish<'a>, id: &str| {
            ctx.memo
                .get(id)
                .copied()
                .or_else(|| ctx.visiting.contains(id).then_some(0.0))
        };
        if let Some(f) = known(ctx, id) {
            return f;
        }
        let enter = |ctx: &mut Finish<'a>, id: &'a str| {
            ctx.visiting.insert(id);
            Frame {
                id,
                preds: self.predecessors(id, ctx),
                next: 0,
                best: 0.0,
                best_pred: None,
                best_dur: -1.0,
            }
        };
        let mut stack = vec![enter(ctx, id)];
        // A finished frame's (id, finish), for its parent to weigh
        let mut done: Option<(&'a str, f64)> = None;
        loop {
            let frame = stack.last_mut().expect("a frame until the root finishes");
            if let Some((p, f)) = done.take() {
                let d = ctx.duration.get(p).copied().unwrap_or(0.0);
                if finishes_later(f, d, frame.best, frame.best_dur) {
                    (frame.best, frame.best_pred, frame.best_dur) = (f, Some(p), d);
                }
            }
            if let Some(&p) = frame.preds.get(frame.next) {
                frame.next += 1;
                match known(ctx, p) {
                    Some(f) => done = Some((p, f)),
                    None => stack.push(enter(ctx, p)),
                }
                continue;
            }
            let frame = stack.pop().expect("the frame just read");
            ctx.visiting.remove(frame.id);
            let value = frame.best + ctx.duration.get(frame.id).copied().unwrap_or(0.0);
            ctx.memo.insert(frame.id, value);
            ctx.pred.insert(frame.id, frame.best_pred);
            if stack.is_empty() {
                return value;
            }
            done = Some((frame.id, value));
        }
    }

    fn critical_path(&self, durations: &'a [(&'a str, f64)]) -> (Vec<&'a str>, f64) {
        let mut ctx = Finish {
            durations,
            duration: durations.iter().copied().collect(),
            memo: HashMap::new(),
            pred: HashMap::new(),
            visiting: HashSet::new(),
        };
        let (mut terminal, mut terminal_finish, mut terminal_dur) = (None, -1.0, -1.0);
        for &(id, d) in ctx.durations {
            let f = self.finish_estimate(id, &mut ctx);
            if finishes_later(f, d, terminal_finish, terminal_dur) {
                (terminal, terminal_finish, terminal_dur) = (Some(id), f, d);
            }
        }
        let mut path = vec![];
        let mut seen = HashSet::new();
        let mut node = terminal;
        while let Some(n) = node.filter(|n| seen.insert(*n)) {
            path.push(n);
            node = ctx.pred.get(n).copied().flatten();
        }
        path.reverse();
        let duration = if terminal.is_none() {
            0.0
        } else {
            terminal_finish
        };
        (path, duration)
    }

    /// When the task became eligible, regardless of slots
    fn ready_time(&self, id: &'a str, run_start: f64) -> f64 {
        let timing = |id: &str| self.perf.timing(id);
        let start = timing(id).and_then(|t| t.start);
        let mut result = run_start;
        for dep in self.deps(id) {
            if let Some(end) = timing(&dep.id).and_then(|t| t.end) {
                result = result.max(end);
            }
        }
        for dep in self.continuous_deps(id) {
            let producer = timing(&dep.id);
            let usable = if dep.wait_for.as_deref() == Some("ready") {
                producer.and_then(|p| p.ready.or(p.start))
            } else {
                producer.and_then(|p| p.start)
            };
            if let Some(usable) = usable {
                result = result.max(usable);
            }
        }
        for sibling in self.siblings(id) {
            let end = timing(sibling).and_then(|t| t.end);
            if let (Some(end), Some(start)) = (end, start)
                && end <= start
            {
                result = result.max(end);
            }
        }
        result
    }

    fn critical_path_top(
        &self,
        path: &[&str],
        durations: &HashMap<&str, f64>,
        critical_path_duration: f64,
    ) -> Vec<TaskDurationRow> {
        let mut rows: Vec<TaskDurationRow> = path
            .iter()
            .filter(|id| {
                !self
                    .perf
                    .statuses
                    .get(**id)
                    .is_some_and(|s| s.is_cache_hit())
            })
            .map(|id| TaskDurationRow {
                id: id.to_string(),
                duration: durations.get(id).copied().unwrap_or(0.0),
            })
            .filter(|t| t.duration >= CRITICAL_PATH_TOP_MIN_FRACTION * critical_path_duration)
            .collect();
        rows.sort_by(|a, b| b.duration.total_cmp(&a.duration));
        rows.truncate(3);
        rows
    }

    fn failed_tasks(&self) -> Vec<String> {
        let mut rows: Vec<(&str, f64)> = self
            .perf
            .timings
            .iter()
            .filter_map(|(id, t)| match (t.continuous, t.start, t.end) {
                (false, Some(start), Some(end))
                    if self.perf.statuses.get(id) == Some(&TaskStatus::Failure) =>
                {
                    Some((id.as_str(), (end - start).max(0.0)))
                }
                _ => None,
            })
            .collect();
        rows.sort_by(|a, b| b.1.total_cmp(&a.1));
        rows.into_iter().map(|(id, _)| id.to_string()).collect()
    }

    fn summary(&self, env: &PerformanceEnv) -> Option<PerformanceSummary> {
        let timed = self.timed();
        if timed.is_empty() {
            return None;
        }
        let durations: Vec<(&str, f64)> = timed
            .iter()
            .map(|t| (t.id, (t.end - t.start).max(0.0)))
            .collect();
        let total_work: f64 = durations.iter().fold(0.0, |sum, (_, d)| sum + d);
        let run_start = timed.iter().fold(f64::INFINITY, |m, t| m.min(t.start));
        let run_end = timed.iter().fold(f64::NEG_INFINITY, |m, t| m.max(t.end));
        let task_window = (run_end - run_start).max(0.0);

        let eligible: HashMap<&str, f64> = timed
            .iter()
            .map(|t| (t.id, self.ready_time(t.id, run_start)))
            .collect();
        let (path, critical_path_duration) = self.critical_path(&durations);
        let parallel = self.perf.parallel.max(1);
        let timespans = build_timespans(&timed, &eligible, parallel);

        let mut hash_windows: Vec<(f64, f64)> = env
            .hash_windows
            .iter()
            .filter_map(|w| Some((*w.first()?, *w.get(1)?)))
            .collect();
        hash_windows.extend(&self.perf.hash_windows);
        let run_duration = task_window + pre_dispatch_hash_time(run_start, &hash_windows);
        let overhead = (run_duration - critical_path_duration).max(0.0);

        let (coordinator_overhead, recoverable_by_machines, recoverable_by_parallel) =
            split_overhead(
                &timespans,
                parallel,
                overhead,
                total_work,
                env.cores,
                critical_path_duration,
            );
        let duration_of: HashMap<&str, f64> = durations.iter().copied().collect();
        let critical_path_top = self.critical_path_top(&path, &duration_of, critical_path_duration);

        let mut cache_hits = 0;
        let mut ran = 0;
        for status in self.perf.statuses.values() {
            if status.is_cache_hit() {
                cache_hits += 1;
            } else if *status == TaskStatus::Success {
                ran += 1;
            }
        }
        let coordinator_dominated = coordinator_overhead >= MEANINGFUL_OVERHEAD
            && coordinator_overhead > 3.0 * critical_path_duration;

        Some(PerformanceSummary {
            run_duration,
            critical_path_duration,
            critical_path_task_count: path.len() as u32,
            critical_path_top,
            failed_tasks: self.failed_tasks(),
            overhead,
            recoverable_by_parallel,
            recoverable_by_machines,
            coordinator_overhead,
            parallel: parallel as f64,
            cores: env.cores,
            is_ci: env.is_ci,
            can_distribute: env.is_ci && !env.distributing && !env.cloud_opted_out,
            distributing: env.distributing,
            coordinator_dominated,
            cache_hits,
            cacheable_count: cache_hits + ran,
            cache_skipped: env.skip_nx_cache,
            remote_cache_enabled: env.remote_cache_enabled,
            cloud_opted_out: env.cloud_opted_out,
        })
    }
}

/// Higher finish wins, ties broken by the longer-running task
fn finishes_later(finish: f64, dur: f64, best_finish: f64, best_dur: f64) -> bool {
    finish > best_finish || (finish == best_finish && dur > best_dur)
}

fn merge_intervals(intervals: &[(f64, f64)]) -> Vec<(f64, f64)> {
    let mut by_start = intervals.to_vec();
    by_start.sort_by(|a, b| a.0.total_cmp(&b.0));
    let mut merged: Vec<(f64, f64)> = vec![];
    for (start, end) in by_start {
        match merged.last_mut() {
            Some(previous) if start <= previous.1 => previous.1 = previous.1.max(end),
            _ => merged.push((start, end)),
        }
    }
    merged
}

/// Hashing before the first task started, back to the first gap over
/// `PRE_DISPATCH_HASH_GAP`
fn pre_dispatch_hash_time(first_task_start: f64, hash_windows: &[(f64, f64)]) -> f64 {
    let windows: Vec<(f64, f64)> = hash_windows
        .iter()
        .map(|&(start, end)| (start, end.min(first_task_start)))
        .filter(|(start, end)| end > start)
        .collect();
    let mut total = 0.0;
    let mut contiguous_from = first_task_start;
    for (start, end) in merge_intervals(&windows).into_iter().rev() {
        if end < contiguous_from - PRE_DISPATCH_HASH_GAP {
            break;
        }
        total += end - start;
        contiguous_from = start;
    }
    total
}

fn build_timespans(
    timed: &[TimedTask],
    eligible: &HashMap<&str, f64>,
    parallel: usize,
) -> Vec<Timespan> {
    #[derive(Default, Clone, Copy)]
    struct Delta {
        occ: isize,
        waiting: isize,
        non_parallel: isize,
    }
    let mut deltas: HashMap<u64, Delta> = HashMap::new();
    let mut add = |time: f64, f: &dyn Fn(&mut Delta)| f(deltas.entry(time.to_bits()).or_default());
    for t in timed {
        let weight = if t.non_parallel { parallel as isize } else { 1 };
        add(t.start, &|d| d.occ += weight);
        add(t.end, &|d| d.occ -= weight);
        if t.non_parallel {
            add(t.start, &|d| d.non_parallel += 1);
            add(t.end, &|d| d.non_parallel -= 1);
        }
        let elig = eligible.get(t.id).copied().unwrap_or(t.start);
        if elig < t.start {
            add(elig, &|d| d.waiting += 1);
            add(t.start, &|d| d.waiting -= 1);
        }
    }
    let mut times: Vec<f64> = deltas.keys().map(|&b| f64::from_bits(b)).collect();
    times.sort_by(f64::total_cmp);
    let mut timespans = vec![];
    let (mut occ, mut waiting, mut non_parallel) = (0isize, 0isize, 0isize);
    for (i, &time) in times.iter().enumerate() {
        let d = deltas[&time.to_bits()];
        occ += d.occ;
        waiting += d.waiting;
        non_parallel += d.non_parallel;
        if let Some(&next) = times.get(i + 1)
            && next > time
        {
            timespans.push(Timespan {
                start: time,
                end: next,
                occ: occ.max(0) as usize,
                waiting: waiting.max(0) as usize,
                non_parallel: non_parallel.max(0) as usize,
            });
        }
    }
    timespans
}

/// (coordinator, recoverable by machines, recoverable by --parallel), which sum
/// to `overhead`
fn split_overhead(
    timespans: &[Timespan],
    parallel: usize,
    overhead: f64,
    total_work: f64,
    cores: f64,
    critical_path_duration: f64,
) -> (f64, f64, f64) {
    let mut slot_contended = 0.0;
    let mut non_parallel_contended = 0.0;
    for s in timespans {
        if s.occ >= parallel && s.waiting > 0 {
            let dur = s.end - s.start;
            slot_contended += dur;
            if s.non_parallel > 0 {
                non_parallel_contended += dur;
            }
        }
    }
    let by_slots = overhead.min(slot_contended);
    let non_parallel = by_slots.min(non_parallel_contended);
    let ordinary = by_slots - non_parallel;
    let machine_bound = if (parallel as f64) < cores {
        (total_work / cores - critical_path_duration).max(0.0)
    } else {
        f64::INFINITY
    };
    let ordinary_by_machines = ordinary.min(machine_bound);
    (
        overhead - by_slots,
        non_parallel + ordinary_by_machines,
        ordinary - ordinary_by_machines,
    )
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use serde::Deserialize;

    use super::*;
    use crate::native::tasks::orchestrator::graph::OrchestratorTaskGraph;
    use crate::native::tasks::types::TaskGraphEdge;
    use crate::native::tasks::types::{Task, TaskTarget};

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct CaseTask {
        id: String,
        continuous: bool,
        parallelism: bool,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Edge {
        id: String,
        wait_for: Option<String>,
    }

    #[derive(Deserialize)]
    struct Ended {
        id: String,
        status: TaskStatus,
        start: Option<f64>,
        end: Option<f64>,
    }

    #[derive(Deserialize)]
    #[serde(tag = "op", rename_all = "camelCase")]
    enum Event {
        Batch {
            ids: Vec<String>,
        },
        Ready {
            id: String,
            now: f64,
            status: String,
        },
        End {
            results: Vec<Ended>,
        },
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Case {
        tasks: Vec<CaseTask>,
        dependencies: BTreeMap<String, Vec<String>>,
        continuous_dependencies: BTreeMap<String, Vec<Edge>>,
        parallel: usize,
        events: Vec<Event>,
        env: PerformanceEnv,
        summary: Option<PerformanceSummary>,
    }

    fn replay(case: &Case) -> Option<PerformanceSummary> {
        let tasks: Vec<Task> = case
            .tasks
            .iter()
            .map(|t| Task {
                id: t.id.clone(),
                target: TaskTarget {
                    project: t.id.split(':').next().unwrap().into(),
                    target: "t".into(),
                    configuration: None,
                },
                project_root: None,
                continuous: Some(t.continuous),
                parallelism: Some(t.parallelism),
                cache: true,
                outputs: vec![],
                ..Default::default()
            })
            .collect();
        let edges = |id: &str| -> Vec<TaskGraphEdge> {
            case.dependencies[id]
                .iter()
                .map(|d| TaskGraphEdge {
                    id: d.clone(),
                    ..Default::default()
                })
                .collect()
        };
        let continuous_edges = |id: &str| -> Vec<TaskGraphEdge> {
            case.continuous_dependencies[id]
                .iter()
                .map(|d| TaskGraphEdge {
                    id: d.id.clone(),
                    wait_for: d.wait_for.clone(),
                    inputs: None,
                })
                .collect()
        };
        let graph = IndexedTaskGraph::new(OrchestratorTaskGraph {
            roots: vec![],
            dependencies: tasks.iter().map(|t| edges(&t.id)).collect(),
            continuous_dependencies: tasks.iter().map(|t| continuous_edges(&t.id)).collect(),
            tasks,
        })
        .unwrap();
        let graph = Arc::new(graph);
        let mut perf = Performance::default();
        perf.start_run(&graph, case.parallel);
        for event in &case.events {
            match event {
                Event::Batch { ids } => perf.register_running_batch(ids),
                Event::Ready { id, now, status } => {
                    if status == "ready" {
                        perf.set_task_ready(id, *now);
                    }
                }
                Event::End { results } => {
                    let ended: Vec<EndedTask> = results
                        .iter()
                        .map(|r| EndedTask {
                            task: &graph.tasks[graph.idx(&r.id).unwrap()],
                            status: r.status,
                            code: 0,
                            hash: None,
                            start_time: r.start,
                            end_time: r.end,
                            terminal_output: None,
                        })
                        .collect();
                    perf.end_tasks(&ended, 0, 0.0);
                }
            }
        }
        perf.summary(&case.env)
    }

    #[test]
    fn summarizes_as_the_js_analysis_does() {
        let cases: Vec<Case> =
            serde_json::from_str(include_str!("../fixtures/performance-corpus.json")).unwrap();
        let mut mismatched = 0;
        for (i, case) in cases.iter().enumerate() {
            let got = replay(case);
            if got != case.summary {
                mismatched += 1;
                if mismatched <= 3 {
                    eprintln!("case {i}:\n got {got:#?}\nwant {:#?}", case.summary);
                }
            }
        }
        assert_eq!(mismatched, 0, "of {} cases", cases.len());
    }

    fn task(id: &str, continuous: bool) -> Task {
        Task {
            id: id.into(),
            target: TaskTarget {
                project: id.split(':').next().unwrap().into(),
                target: "t".into(),
                configuration: None,
            },
            project_root: None,
            continuous: Some(continuous),
            parallelism: Some(true),
            cache: true,
            outputs: vec![],
            ..Default::default()
        }
    }

    fn env() -> PerformanceEnv {
        PerformanceEnv {
            hash_windows: vec![],
            skip_nx_cache: false,
            remote_cache_enabled: false,
            cloud_opted_out: false,
            is_ci: false,
            distributing: false,
            cores: 4.0,
        }
    }

    fn ended(task: &Task, start: f64, end: f64) -> EndedTask<'_> {
        EndedTask {
            task,
            status: TaskStatus::Success,
            code: 0,
            hash: None,
            start_time: Some(start),
            end_time: Some(end),
            terminal_output: None,
        }
    }

    #[test]
    fn a_server_is_ready_from_the_first_time_it_says_so() {
        // `d` waits for `server` to be ready, then for `x`'s slot
        let graph = Arc::new(
            IndexedTaskGraph::new(OrchestratorTaskGraph {
                tasks: vec![
                    task("server:t", true),
                    task("x:t", false),
                    task("d:t", false),
                ],
                roots: vec![],
                dependencies: vec![vec![], vec![], vec![]],
                continuous_dependencies: vec![
                    vec![],
                    vec![],
                    vec![TaskGraphEdge {
                        id: "server:t".into(),
                        wait_for: Some("ready".into()),
                        inputs: None,
                    }],
                ],
            })
            .unwrap(),
        );
        let mut perf = Performance::default();
        perf.start_run(&graph, 1);
        perf.set_task_ready("server:t", 1000.0);
        perf.set_task_ready("server:t", 2500.0);
        perf.end_tasks(&[ended(&graph.tasks[1], 0.0, 3000.0)], 0, 0.0);
        perf.end_tasks(&[ended(&graph.tasks[2], 3000.0, 4000.0)], 0, 0.0);
        // Queued from 1000, not 2500, to 3000: all 1000ms of overhead
        let summary = perf.summary(&env()).unwrap();
        assert_eq!(summary.recoverable_by_parallel, 1000.0);
        assert_eq!(summary.coordinator_overhead, 0.0);
    }

    /// A chain of `n` tasks, each `each` ms, ending at `start + n * each`
    fn chain(n: usize) -> Arc<IndexedTaskGraph> {
        let dependencies = (0..n)
            .map(|i| match i {
                0 => vec![],
                i => vec![TaskGraphEdge {
                    id: format!("p{}:t", i - 1),
                    ..Default::default()
                }],
            })
            .collect();
        Arc::new(
            IndexedTaskGraph::new(OrchestratorTaskGraph {
                tasks: (0..n).map(|i| task(&format!("p{i}:t"), false)).collect(),
                roots: vec![],
                dependencies,
                continuous_dependencies: vec![vec![]; n],
            })
            .unwrap(),
        )
    }

    fn run_chain(graph: &Arc<IndexedTaskGraph>, start: f64, each: f64) -> Performance {
        let mut perf = Performance::default();
        perf.start_run(graph, 1);
        let ended: Vec<EndedTask> = graph
            .tasks
            .iter()
            .enumerate()
            .map(|(i, t)| ended(t, start + i as f64 * each, start + (i + 1) as f64 * each))
            .collect();
        perf.end_tasks(&ended, 0, 0.0);
        perf
    }

    #[test]
    fn lists_at_most_three_of_the_critical_path_s_longest_tasks() {
        let graph = chain(4);
        let summary = run_chain(&graph, 0.0, 1000.0).summary(&env()).unwrap();
        assert_eq!(summary.critical_path_task_count, 4);
        assert_eq!(summary.critical_path_top.len(), 3);
    }

    #[test]
    fn coordinator_time_dominates_only_past_three_times_the_critical_path() {
        let graph = chain(1);
        let perf = run_chain(&graph, 10_000.0, 1000.0);
        // Hashing right up to the first task: overhead is exactly 3x the path
        let dominated = |from: f64| {
            let env = PerformanceEnv {
                hash_windows: vec![vec![from, 10_000.0]],
                ..env()
            };
            perf.summary(&env).unwrap().coordinator_dominated
        };
        assert!(!dominated(7000.0));
        assert!(dominated(6999.0));
    }

    #[test]
    fn a_chain_deeper_than_a_small_stack_still_has_a_critical_path() {
        let n = 50_000;
        let perf = run_chain(&chain(n), 0.0, 1.0);
        let summary = std::thread::Builder::new()
            .stack_size(256 * 1024)
            .spawn(move || perf.summary(&env()).unwrap())
            .unwrap()
            .join()
            .unwrap();
        assert_eq!(summary.critical_path_task_count, n as u32);
    }

    #[test]
    fn counts_the_orchestrator_s_own_hashing_before_the_first_task() {
        let graph = Arc::new(
            IndexedTaskGraph::new(OrchestratorTaskGraph {
                tasks: vec![task("a:t", false)],
                roots: vec![],
                dependencies: vec![vec![]],
                continuous_dependencies: vec![vec![]],
            })
            .unwrap(),
        );
        let mut perf = Performance::default();
        perf.start_run(&graph, 1);
        perf.hashed(500.0, 900.0);
        perf.end_tasks(&[ended(&graph.tasks[0], 1000.0, 3000.0)], 0, 0.0);
        let env = PerformanceEnv {
            hash_windows: vec![vec![800.0, 950.0]],
            ..env()
        };
        // The task's 2000ms plus hashing from 500 to 950
        assert_eq!(perf.summary(&env).unwrap().run_duration, 2450.0);
    }
}
