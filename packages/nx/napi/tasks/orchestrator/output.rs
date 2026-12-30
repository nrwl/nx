use napi::bindgen_prelude::Either3;
use nx_core::tasks::orchestrator::output::{
    self as core, dynamic, settings, static_output, tui_summary,
};

use crate::tui::components::tasks_list::TaskStatus;

/// The fields of a JS `Task` the renderers read
#[napi(object)]
pub struct OutputTask {
    pub id: String,
    pub hash: Option<String>,
}

impl From<OutputTask> for core::OutputTask {
    fn from(task: OutputTask) -> Self {
        Self {
            id: task.id,
            hash: task.hash,
        }
    }
}

/// The fields of a JS `TaskResult` the renderers read
#[napi(object)]
pub struct OutputResult {
    pub task: OutputTask,
    pub status: String,
    pub terminal_output: Option<String>,
}

impl From<OutputResult> for core::OutputResult {
    fn from(result: OutputResult) -> Self {
        Self {
            task: result.task.into(),
            status: result.status,
            terminal_output: result.terminal_output,
        }
    }
}

fn core_tasks(tasks: Vec<OutputTask>) -> Vec<core::OutputTask> {
    tasks.into_iter().map(Into::into).collect()
}

fn core_results(results: Vec<OutputResult>) -> Vec<core::OutputResult> {
    results.into_iter().map(Into::into).collect()
}

#[napi(object)]
pub struct TerminalTask {
    pub id: String,
    pub project: String,
    pub continuous: bool,
    /// `getPrintableCommandArgsForTask(task).join(' ')`
    pub command: String,
}

impl From<TerminalTask> for static_output::TerminalTask {
    fn from(task: TerminalTask) -> Self {
        Self {
            id: task.id,
            project: task.project,
            continuous: task.continuous,
            command: task.command,
        }
    }
}

/// What JS knows of a run that its renderer needs
#[napi(object)]
pub struct OutputSettings {
    /// `runOne`, `runMany`, `summary` or `invokeRunner` for static output,
    /// `dynamic`, or `tui` for the summary the TUI prints at exit
    pub kind: String,
    pub tasks: Vec<TerminalTask>,
    pub project_names: Vec<String>,
    pub initiating_project: Option<String>,
    /// `formatFlags` of each override
    pub override_lines: Vec<String>,
    /// `printsFullTaskOutput(args)`
    pub prints_full_output: bool,
    pub run_one: bool,
    /// Run-one's target
    pub target: Option<String>,
    /// `formatTargetsAndProjects`' text, for dynamic output, and for run-one
    /// and run-many static output with tasks
    pub targets: Option<String>,
    /// `cacheDir`, where static output finds task logs
    pub cache_dir: String,
    /// `overrides.verbose === true`
    pub verbose: bool,
    /// `args.parallel`, when an integer
    pub parallel: Option<u32>,
    /// `!isNxCloudUsed(readNxJson())`: the `nx view-logs` hint may show
    pub view_logs: bool,
    /// A leaf of the task graph is continuous, so the run ends cancelled
    pub continuous_leaf: bool,
    pub colors: bool,
    pub columns: Option<u32>,
}

impl From<OutputSettings> for settings::OutputSettings {
    fn from(settings: OutputSettings) -> Self {
        Self {
            kind: settings.kind,
            tasks: settings.tasks.into_iter().map(Into::into).collect(),
            project_names: settings.project_names,
            initiating_project: settings.initiating_project,
            override_lines: settings.override_lines,
            prints_full_output: settings.prints_full_output,
            run_one: settings.run_one,
            target: settings.target,
            targets: settings.targets,
            cache_dir: settings.cache_dir,
            verbose: settings.verbose,
            parallel: settings.parallel,
            view_logs: settings.view_logs,
            continuous_leaf: settings.continuous_leaf,
            colors: settings.colors,
            columns: settings.columns,
        }
    }
}

#[napi]
pub struct TerminalOutput {
    inner: static_output::TerminalOutput,
}

#[napi]
impl TerminalOutput {
    /// What `startCommand` writes; JS calls it once its own writes are out
    #[napi]
    pub fn write_start(&self, columns: Option<u32>) {
        self.inner.write_start(columns);
    }

    /// What `endCommand` writes; JS calls it once its own writes are out
    #[napi]
    pub fn write_end(&self, columns: Option<u32>) {
        self.inner.write_end(columns);
    }

    #[napi]
    pub fn end_tasks(&mut self, results: Vec<OutputResult>) {
        self.inner.end_tasks(core_results(results));
    }

    #[napi]
    pub fn print_task_terminal_output(
        &mut self,
        task: OutputTask,
        status: String,
        output: Option<String>,
    ) {
        self.inner
            .print_task_terminal_output(task.into(), status, output);
    }

    #[napi]
    pub fn set_cloud_link(&mut self, label: String, url: String) {
        self.inner.set_cloud_link(label, url);
    }

    #[napi]
    pub fn batch_output_available(&mut self, batch_id: String, path: String) {
        self.inner.batch_output_available(batch_id, path);
    }
}

#[napi]
pub struct DynamicOutput {
    inner: dynamic::DynamicOutput,
}

#[napi]
impl DynamicOutput {
    /// What `startCommand` writes, and whether rendering is done, as run-many's
    /// is with no projects. JS calls it once its own writes are out
    #[napi]
    pub fn write_start(&self) -> bool {
        self.inner.write_start()
    }

    /// Where JS builds its renderer, after `getRunner`, which this predates
    #[napi]
    pub fn start_clock(&self) {
        self.inner.start_clock();
    }

    /// What `endCommand` writes; JS calls it once its own writes are out
    #[napi]
    pub fn write_end(&self) {
        self.inner.write_end();
    }

    #[napi]
    pub fn start_tasks(&self, tasks: Vec<OutputTask>) {
        self.inner.start_tasks(core_tasks(tasks));
    }

    #[napi]
    pub fn print_task_terminal_output(
        &self,
        task: OutputTask,
        status: String,
        output: Option<String>,
    ) {
        self.inner
            .print_task_terminal_output(task.into(), status, output);
    }

    #[napi]
    pub fn end_tasks(&self, results: Vec<OutputResult>) {
        self.inner.end_tasks(core_results(results));
    }

    #[napi]
    pub fn set_columns(&self, columns: Option<u32>) {
        self.inner.set_columns(columns);
    }

    /// `clearInterval`, for an exit or the end of rendering
    #[napi]
    pub fn stop(&self) {
        self.inner.stop();
    }

    #[napi]
    pub fn stop_by_signal(&self) {
        self.inner.stop_by_signal();
    }
}

#[napi]
pub struct TuiSummary {
    inner: tui_summary::TuiSummary,
}

#[napi]
impl TuiSummary {
    #[napi]
    pub fn start_tasks(&mut self, tasks: Vec<OutputTask>) {
        self.inner.start_tasks(core_tasks(tasks));
    }

    #[napi]
    pub fn append_task_output(&mut self, task_id: String, output: String) {
        self.inner.append_task_output(task_id, output);
    }

    #[napi]
    pub fn print_task_terminal_output(
        &mut self,
        task: OutputTask,
        status: String,
        output: Option<String>,
    ) {
        self.inner
            .print_task_terminal_output(task.into(), status, output);
    }

    /// Only stopped and skipped tasks change the summary
    #[napi]
    pub fn set_task_status(&mut self, task_id: String, status: TaskStatus) {
        self.inner.set_task_status(task_id, status.into());
    }

    #[napi]
    pub fn end_tasks(&mut self, results: Vec<OutputResult>) {
        self.inner.end_tasks(core_results(results));
    }

    #[napi]
    pub fn batch_output_available(&mut self, batch_id: String, path: String) {
        self.inner.batch_output_available(batch_id, path);
    }

    #[napi]
    pub fn end_command(&mut self) {
        self.inner.end_command();
    }

    /// `targets` is `formatTargetsAndProjects`' text
    #[napi]
    pub fn print_summary(&mut self, targets: String, columns: Option<u32>) {
        self.inner.print_summary(targets, columns);
    }
}

impl TuiSummary {
    /// Where the orchestrator reports stopped and skipped tasks
    pub(super) fn marks(&self) -> tui_summary::SummaryStatuses {
        self.inner.marks()
    }
}

/// The renderer a run's output style needs
#[napi(ts_return_type = "TerminalOutput | DynamicOutput | TuiSummary")]
pub fn create_output(
    settings: OutputSettings,
) -> napi::Result<Either3<TerminalOutput, DynamicOutput, TuiSummary>> {
    Ok(match settings::create_output(settings.into())? {
        settings::RunOutput::Static(inner) => Either3::A(TerminalOutput { inner }),
        settings::RunOutput::Dynamic(inner) => Either3::B(DynamicOutput { inner }),
        settings::RunOutput::Tui(inner) => Either3::C(TuiSummary { inner }),
    })
}
