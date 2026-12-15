use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use napi::bindgen_prelude::*;
use nx_core::db::connection::NxDbConnection;
use nx_core::telemetry::{self, constants::event_dimension};

/// Track an event using the global telemetry instance
#[napi]
pub fn track_event(event_name: String, parameters: Option<HashMap<String, String>>) -> Result<()> {
    Ok(telemetry::track_event(event_name, parameters)?)
}

/// Track a page view using the global telemetry instance
#[napi]
pub fn track_page_view(
    page_title: String,
    page_location: Option<String>,
    parameters: Option<HashMap<String, String>>,
) -> Result<()> {
    Ok(telemetry::track_page_view(
        page_title,
        page_location,
        parameters,
    )?)
}

/// Initialize telemetry using a DB connection.
/// Gets/creates the session ID from the DB, stores the connection
/// for persisting session refreshes, and returns the session ID
/// so the caller can set it as an env var for child processes.
/// Used by CLI and daemon.
#[allow(clippy::too_many_arguments)]
#[napi]
pub fn initialize_telemetry(
    #[napi(ts_arg_type = "ExternalObject<NxDbConnection>")] connection: &External<
        Arc<Mutex<NxDbConnection>>,
    >,
    workspace_id: String,
    user_id: Option<String>,
    nx_version: String,
    package_manager_name: String,
    package_manager_version: Option<String>,
    node_version: String,
    os_arch: String,
    os_platform: String,
    os_release: String,
    is_ci: bool,
    is_nx_cloud: bool,
) -> Result<String> {
    Ok(telemetry::initialize_telemetry(
        connection,
        workspace_id,
        user_id,
        nx_version,
        package_manager_name,
        package_manager_version,
        node_version,
        os_arch,
        os_platform,
        os_release,
        is_ci,
        is_nx_cloud,
    )?)
}

/// Initialize telemetry with a pre-fetched session ID.
/// No DB connection — used by plugin workers that inherit the
/// session ID from their parent process via env var.
/// `sampled_event_rate` is the rate the caller stamps on its sampled events.
#[allow(clippy::too_many_arguments)]
#[napi]
pub fn initialize_telemetry_with_session_id(
    session_id: String,
    workspace_id: String,
    user_id: Option<String>,
    nx_version: String,
    package_manager_name: String,
    package_manager_version: Option<String>,
    node_version: String,
    os_arch: String,
    os_platform: String,
    os_release: String,
    is_ci: bool,
    is_nx_cloud: bool,
    sampled_event_rate: f64,
) -> Result<()> {
    Ok(telemetry::initialize_telemetry_with_session_id(
        session_id,
        workspace_id,
        user_id,
        nx_version,
        package_manager_name,
        package_manager_version,
        node_version,
        os_arch,
        os_platform,
        os_release,
        is_ci,
        is_nx_cloud,
        sampled_event_rate,
    )?)
}

/// Flush all pending telemetry data
/// This should be called before process exit
#[napi]
pub fn flush_telemetry() -> Result<()> {
    Ok(telemetry::flush_telemetry()?)
}

/// Canonical event dimension and metric names for GA4.
/// TypeScript imports these from the native module instead of redefining the strings.
#[napi(object)]
pub struct EventDimensions {
    pub command: String,
    pub generator_name: String,
    pub package_name: String,
    pub package_version: String,
    pub duration: String,
    pub sample_rate: String,
    pub task_count: String,
    pub project_count: String,
    pub cached_task_count: String,
    pub cli_source: String,
    pub interactive: String,
    pub exclude_applied_migrations: String,
    pub include: String,
    pub include_source: String,
    pub multi_major_choice: String,
    pub fetch_method: String,
    pub fetch_fallback_reason: String,
    pub create_commits: String,
    pub agentic_outcome: String,
    pub agent_used: String,
    pub error_name: String,
    pub error_location: String,
    pub migration_name: String,
    pub prompt_choice: String,
    pub majors_crossed: String,
    pub migration_count: String,
    pub applied_count: String,
}

/// Returns the canonical event dimension names.
#[napi]
pub fn get_event_dimensions() -> EventDimensions {
    EventDimensions {
        command: event_dimension::COMMAND.to_string(),
        generator_name: event_dimension::GENERATOR_NAME.to_string(),
        package_name: event_dimension::PACKAGE_NAME.to_string(),
        package_version: event_dimension::PACKAGE_VERSION.to_string(),
        duration: event_dimension::DURATION.to_string(),
        sample_rate: event_dimension::SAMPLE_RATE.to_string(),
        task_count: event_dimension::TASK_COUNT.to_string(),
        project_count: event_dimension::PROJECT_COUNT.to_string(),
        cached_task_count: event_dimension::CACHED_TASK_COUNT.to_string(),
        cli_source: event_dimension::CLI_SOURCE.to_string(),
        interactive: event_dimension::INTERACTIVE.to_string(),
        exclude_applied_migrations: event_dimension::EXCLUDE_APPLIED_MIGRATIONS.to_string(),
        include: event_dimension::INCLUDE.to_string(),
        include_source: event_dimension::INCLUDE_SOURCE.to_string(),
        multi_major_choice: event_dimension::MULTI_MAJOR_CHOICE.to_string(),
        fetch_method: event_dimension::FETCH_METHOD.to_string(),
        fetch_fallback_reason: event_dimension::FETCH_FALLBACK_REASON.to_string(),
        create_commits: event_dimension::CREATE_COMMITS.to_string(),
        agentic_outcome: event_dimension::AGENTIC_OUTCOME.to_string(),
        agent_used: event_dimension::AGENT_USED.to_string(),
        error_name: event_dimension::ERROR_NAME.to_string(),
        error_location: event_dimension::ERROR_LOCATION.to_string(),
        migration_name: event_dimension::MIGRATION_NAME.to_string(),
        prompt_choice: event_dimension::PROMPT_CHOICE.to_string(),
        majors_crossed: event_dimension::MAJORS_CROSSED.to_string(),
        migration_count: event_dimension::MIGRATION_COUNT.to_string(),
        applied_count: event_dimension::APPLIED_COUNT.to_string(),
    }
}
