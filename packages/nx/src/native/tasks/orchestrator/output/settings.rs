//! The renderer a run's output goes through

use super::dynamic::{DynamicOutput, DynamicOutputOptions, DynamicTask};
use super::static_output::{TerminalOutput, TerminalOutputOptions, TerminalTask};
use super::tui_summary::{TuiSummary, TuiSummaryOptions};

/// What JS knows of a run that its renderer needs
#[cfg_attr(test, derive(serde::Deserialize), serde(rename_all = "camelCase"))]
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

/// The renderer a run's output style needs
pub enum RunOutput {
    Static(TerminalOutput),
    Dynamic(DynamicOutput),
    Tui(TuiSummary),
}

/// Makes the renderer, and has colors follow its settings
pub fn create_output(settings: OutputSettings) -> anyhow::Result<RunOutput> {
    colored::control::set_override(settings.colors);
    build_output(settings, log_grouping_enabled())
}

/// `createOutput`, with `isLogGroupingEnabled()`
pub(super) fn build_output(settings: OutputSettings, grouping: bool) -> anyhow::Result<RunOutput> {
    Ok(match settings.kind.as_str() {
        "dynamic" => RunOutput::Dynamic(DynamicOutput::new(DynamicOutputOptions {
            run_one: settings.run_one,
            tasks: settings
                .tasks
                .into_iter()
                .map(|t| DynamicTask {
                    id: t.id,
                    project: t.project,
                })
                .collect(),
            initiating_project: settings.initiating_project,
            target_name: settings.target.unwrap_or_default(),
            targets: settings.targets.unwrap_or_default(),
            project_count: settings.project_names.len() as u32,
            override_lines: settings.override_lines,
            verbose: settings.verbose,
            parallel: settings.parallel,
            view_logs: settings.view_logs,
            grouping,
            colors: settings.colors,
            columns: settings.columns,
        })),
        "tui" => RunOutput::Tui(TuiSummary::new(TuiSummaryOptions {
            task_count: settings.tasks.len() as u32,
            run_one: settings.run_one,
            initiating_project: settings.initiating_project,
            target: settings.target,
            continuous_leaf: settings.continuous_leaf,
            override_lines: settings.override_lines,
            view_logs: settings.view_logs,
            grouping,
            colors: settings.colors,
        })),
        _ => RunOutput::Static(TerminalOutput::new(TerminalOutputOptions {
            style: settings.kind,
            tasks: settings.tasks,
            project_names: settings.project_names,
            initiating_project: settings.initiating_project,
            override_lines: settings.override_lines,
            prints_full_output: settings.prints_full_output,
            targets: settings.targets,
            cache_dir: settings.cache_dir,
            grouping,
            colors: settings.colors,
        })?),
    })
}

/// `isLogGroupingEnabled()`
pub(in crate::tasks::orchestrator) fn log_grouping_enabled() -> bool {
    std::env::var("NX_SKIP_LOG_GROUPING").as_deref() != Ok("true")
        && std::env::var_os("GITHUB_ACTIONS").is_some_and(|v| !v.is_empty())
}
