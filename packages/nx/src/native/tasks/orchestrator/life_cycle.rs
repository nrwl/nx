//! The orchestrator's one composite life cycle: the TUI, JS's composite
//! through the host, then the Rust life cycles, as JS's `CompositeLifeCycle`

use super::host::warn_on_failure;
use super::*;
use crate::native::tasks::life_cycles::LifeCycleSet;
use serde::Serialize;

pub type Hook<'a> = LocalBoxFuture<'a, anyhow::Result<()>>;

pub fn heard<'a>() -> Hook<'a> {
    futures::future::ok(()).boxed_local()
}

/// One listener to the run; a hook it has no use for does nothing
pub trait LifeCycle {
    fn start_command(&self, _total: usize, _discrete: usize) -> Hook<'_> {
        heard()
    }
    /// A later member's `start_command` failed, so no `end_command` follows
    fn command_failed(&self) {}
    /// `ended`: what the Rust life cycles hand back
    fn end_command<'a>(
        &'a self,
        _batch_logs: &'a [(String, String)],
        _ended: &'a mut Option<CommandEnd>,
    ) -> Hook<'a> {
        heard()
    }
    fn start_run(&self, _graph: &Arc<IndexedTaskGraph>, _parallel: usize) {}
    fn schedule_tasks<'a>(&'a self, _task_ids: &'a [String]) -> Hook<'a> {
        heard()
    }
    fn start_tasks<'a>(&'a self, _tasks: &'a [&'a Task], _group_id: usize, _now: f64) -> Hook<'a> {
        heard()
    }
    fn print_outputs<'a>(&'a self, _outputs: &'a [Printed<'a>]) -> Hook<'a> {
        heard()
    }
    fn end_tasks<'a>(&'a self, _ended: &'a TasksEnded<'a>) -> Hook<'a> {
        heard()
    }
    fn set_task_statuses<'a>(&'a self, _statuses: &'a [StatusUpdate]) -> Hook<'a> {
        heard()
    }
    fn set_task_readiness<'a>(&'a self, _task_id: &'a str, _status: TaskReadiness) -> Hook<'a> {
        heard()
    }
    fn set_estimated_task_timings<'a>(&'a self, _timings: &'a HashMap<String, f64>) -> Hook<'a> {
        heard()
    }
    fn register_running_batch(&self, _task_ids: &[String]) {}
    fn hashed(&self, _start: f64, _end: f64) {}
}

/// One task's output, as `printTaskTerminalOutput` takes it
#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Printed<'a> {
    pub task_id: &'a str,
    pub status: TaskStatus,
    pub terminal_output: &'a str,
}

pub struct TasksEnded<'a> {
    pub ended: &'a [EndedTask<'a>],
    /// Outputs shown before the tasks end: what `postRunSteps` prints
    pub shown: &'a [Printed<'a>],
    pub group_id: usize,
    pub now: f64,
    pub js: JsEnd<'a>,
}

/// How JS hears tasks end
pub enum JsEnd<'a> {
    EndTasks {
        results: &'a [TaskResult],
        times: &'a [TaskTimes],
    },
    PostRun(PostRun<'a>),
}

/// Each hook reaches every member in order, even after one fails, and
/// returns the first failure
macro_rules! each {
    ($members:expr, $m:ident => $hook:expr) => {{
        let mut first = Ok(());
        for $m in $members.iter() {
            let heard = $hook.await;
            if first.is_ok() {
                first = heard;
            }
        }
        first
    }};
}

pub struct CompositeLifeCycle(Vec<Box<dyn LifeCycle>>);

impl CompositeLifeCycle {
    pub fn new(members: Vec<Box<dyn LifeCycle>>) -> Self {
        Self(members)
    }

    /// A failure ends the members that started, and the rest never start
    pub async fn start_command(&self, total: usize, discrete: usize) -> anyhow::Result<()> {
        for (i, member) in self.0.iter().enumerate() {
            if let Err(e) = member.start_command(total, discrete).await {
                for started in &self.0[..i] {
                    started.command_failed();
                }
                return Err(e);
            }
        }
        Ok(())
    }

    pub async fn end_command(
        &self,
        batch_logs: &[(String, String)],
    ) -> anyhow::Result<Option<CommandEnd>> {
        let mut ended = None;
        let heard: anyhow::Result<()> = each!(self.0, m => m.end_command(batch_logs, &mut ended));
        heard.map(|_| ended)
    }

    pub fn start_run(&self, graph: &Arc<IndexedTaskGraph>, parallel: usize) {
        for m in &self.0 {
            m.start_run(graph, parallel);
        }
    }

    pub async fn schedule_tasks(&self, task_ids: &[String]) -> anyhow::Result<()> {
        each!(self.0, m => m.schedule_tasks(task_ids))
    }

    pub async fn start_tasks(
        &self,
        tasks: &[&Task],
        group_id: usize,
        now: f64,
    ) -> anyhow::Result<()> {
        each!(self.0, m => m.start_tasks(tasks, group_id, now))
    }

    pub async fn print_outputs(&self, outputs: &[Printed<'_>]) -> anyhow::Result<()> {
        each!(self.0, m => m.print_outputs(outputs))
    }

    pub async fn print_output(
        &self,
        task_id: &str,
        status: TaskStatus,
        terminal_output: &str,
    ) -> anyhow::Result<()> {
        self.print_outputs(&[Printed {
            task_id,
            status,
            terminal_output,
        }])
        .await
    }

    pub async fn end_tasks(&self, ended: &TasksEnded<'_>) -> anyhow::Result<()> {
        each!(self.0, m => m.end_tasks(ended))
    }

    // These only show, so a failure warns

    pub async fn set_task_statuses(&self, statuses: &[StatusUpdate]) {
        if !statuses.is_empty() {
            warn_on_failure(
                "setTaskStatus",
                each!(self.0, m => m.set_task_statuses(statuses)),
            );
        }
    }

    pub async fn set_task_status(
        &self,
        task_id: &str,
        status: TaskStatus,
        display: Option<TuiTaskStatus>,
    ) {
        self.set_task_statuses(&[StatusUpdate {
            task_id: task_id.to_string(),
            status,
            display,
        }])
        .await
    }

    pub async fn set_task_readiness(&self, task_id: &str, status: TaskReadiness) {
        let heard = each!(self.0, m => m.set_task_readiness(task_id, status));
        warn_on_failure("setTaskReadiness", heard);
    }

    pub async fn set_estimated_task_timings(&self, timings: &HashMap<String, f64>) {
        let heard = each!(self.0, m => m.set_estimated_task_timings(timings));
        warn_on_failure("showEstimatedTimings", heard);
    }

    pub fn register_running_batch(&self, task_ids: &[String]) {
        for m in &self.0 {
            m.register_running_batch(task_ids);
        }
    }

    pub fn hashed(&self, start: f64, end: f64) {
        for m in &self.0 {
            m.hashed(start, end);
        }
    }
}

/// JS's composite: the runner's own life cycle, the task results and Rust's
/// renderers, through host calls
pub struct HostLifeCycle(pub Rc<dyn Host>);

impl HostLifeCycle {
    fn calls(&self) -> HostCalls<'_> {
        HostCalls(&*self.0)
    }
}

impl LifeCycle for HostLifeCycle {
    fn start_command(&self, total: usize, discrete: usize) -> Hook<'_> {
        async move { self.calls().start_command(total, discrete).await }.boxed_local()
    }

    fn end_command<'a>(
        &'a self,
        batch_logs: &'a [(String, String)],
        _ended: &'a mut Option<CommandEnd>,
    ) -> Hook<'a> {
        async move { self.calls().end_command(batch_logs).await }.boxed_local()
    }

    fn schedule_tasks<'a>(&'a self, task_ids: &'a [String]) -> Hook<'a> {
        async move { self.calls().schedule_tasks(task_ids).await }.boxed_local()
    }

    fn start_tasks<'a>(&'a self, tasks: &'a [&'a Task], group_id: usize, now: f64) -> Hook<'a> {
        let ids: Vec<String> = tasks.iter().map(|t| t.id.clone()).collect();
        async move { self.calls().start_tasks(&ids, group_id, now).await }.boxed_local()
    }

    fn print_outputs<'a>(&'a self, outputs: &'a [Printed<'a>]) -> Hook<'a> {
        async move { self.calls().print_task_terminal_outputs(outputs).await }.boxed_local()
    }

    fn end_tasks<'a>(&'a self, ended: &'a TasksEnded<'a>) -> Hook<'a> {
        async move {
            match &ended.js {
                JsEnd::EndTasks { results, times } => {
                    self.calls().end_tasks(results, times, ended.group_id).await
                }
                JsEnd::PostRun(steps) => self.calls().post_run_steps(steps).await,
            }
        }
        .boxed_local()
    }

    /// The TUI summary, which sits in JS's composite
    fn set_task_statuses<'a>(&'a self, statuses: &'a [StatusUpdate]) -> Hook<'a> {
        self.0.summary_statuses(statuses)
    }
}

impl LifeCycle for LifeCycleSet {
    fn start_command(&self, _total: usize, _discrete: usize) -> Hook<'_> {
        LifeCycleSet::start_command(self);
        heard()
    }

    fn end_command<'a>(
        &'a self,
        _batch_logs: &'a [(String, String)],
        ended: &'a mut Option<CommandEnd>,
    ) -> Hook<'a> {
        *ended = Some(LifeCycleSet::end_command(self));
        heard()
    }

    fn start_run(&self, graph: &Arc<IndexedTaskGraph>, parallel: usize) {
        LifeCycleSet::start_run(self, graph, parallel);
    }

    fn start_tasks<'a>(&'a self, tasks: &'a [&'a Task], group_id: usize, now: f64) -> Hook<'a> {
        LifeCycleSet::start_tasks(self, tasks, group_id, now);
        heard()
    }

    fn end_tasks<'a>(&'a self, ended: &'a TasksEnded<'a>) -> Hook<'a> {
        LifeCycleSet::end_tasks(self, ended.ended, ended.group_id, ended.now);
        heard()
    }

    fn set_task_readiness<'a>(&'a self, task_id: &'a str, status: TaskReadiness) -> Hook<'a> {
        if status == TaskReadiness::Ready {
            self.set_task_ready(task_id);
        }
        heard()
    }

    fn register_running_batch(&self, task_ids: &[String]) {
        LifeCycleSet::register_running_batch(self, task_ids);
    }

    fn hashed(&self, start: f64, end: f64) {
        LifeCycleSet::hashed(self, start, end);
    }
}
