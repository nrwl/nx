//! Telemetry service for tracking analytics events
//!
//! This module provides a global TelemetryService instance, used both by the
//! JS-facing functions and directly by Rust code.
//!
//! The service uses an unbounded channel architecture with a background task
//! that batches events and sends them every 50ms. Page view events are
//! prioritized over regular events.
//!
//! # Example usage from Rust code:
//! ```rust,no_run
//! use nx_core::telemetry::track_rust_event;
//! use std::collections::HashMap;
//!
//! let mut params = HashMap::new();
//! params.insert("project_count".to_string(), "42".to_string());
//! track_rust_event("workspace_analyzed", params);
//! ```

pub mod constants;
mod service;

use anyhow::{Result, anyhow};
use once_cell::sync::OnceCell;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use crate::db::connection::NxDbConnection;
use constants::SESSION_TIMEOUT_SECS;
use service::{TelemetryOptions, TelemetryService, is_session_within_rate, persist_session_to_db};

// Global telemetry instance for Rust code to use directly
static GLOBAL_TELEMETRY: OnceCell<Arc<TelemetryService>> = OnceCell::new();

/// Track an event using the global telemetry instance
pub fn track_event(event_name: String, parameters: Option<HashMap<String, String>>) -> Result<()> {
    tracing::trace!("Tracking event: {}", event_name);
    if let Some(telemetry) = GLOBAL_TELEMETRY.get() {
        telemetry.track_event_impl(event_name, parameters)?;
    } else {
        tracing::trace!("Telemetry not initialized, skipping event");
    }
    Ok(())
}

/// Track a page view using the global telemetry instance
pub fn track_page_view(
    page_title: String,
    page_location: Option<String>,
    parameters: Option<HashMap<String, String>>,
) -> Result<()> {
    tracing::trace!(
        "Tracking page view: {} (location: {:?})",
        page_title,
        page_location
    );
    if let Some(telemetry) = GLOBAL_TELEMETRY.get() {
        telemetry.track_page_view_impl(page_title, page_location, parameters)?;
    } else {
        tracing::trace!("Telemetry not initialized, skipping page view");
    }
    Ok(())
}

/// Initialize telemetry using a DB connection.
/// Gets/creates the session ID from the DB, stores the connection
/// for persisting session refreshes, and returns the session ID
/// so the caller can set it as an env var for child processes.
/// Used by CLI and daemon.
pub fn initialize_telemetry(
    connection: &Arc<Mutex<NxDbConnection>>,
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
    tracing::trace!(
        "Initializing telemetry service for workspace: {}",
        workspace_id
    );

    let session_id = get_or_create_session_id(connection)?;

    // The CLI and the daemon report unsampled events, so they always send.
    init_service(
        true,
        TelemetryOptions {
            session_id: session_id.clone(),
            db_connection: Some(connection.clone()),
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
        },
    )?;

    Ok(session_id)
}

/// Initialize telemetry with a pre-fetched session ID.
/// No DB connection — used by plugin workers that inherit the
/// session ID from their parent process via env var.
/// `sampled_event_rate` is the rate the caller stamps on its sampled events.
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
    tracing::trace!(
        "Initializing telemetry service (session from env) for workspace: {}",
        workspace_id
    );

    // A session outside the rate drops every sampled event this process tracks,
    // so its client waits for an event it can send.
    let sends_sampled_events = is_session_within_rate(&session_id, sampled_event_rate);
    init_service(
        sends_sampled_events,
        TelemetryOptions {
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
            db_connection: None,
        },
    )
}

fn init_service(build_client: bool, opts: TelemetryOptions) -> Result<()> {
    let service = TelemetryService::new(opts)?;
    if build_client && !service.ensure_client() {
        return Err(anyhow!("Failed to create HTTP client"));
    }

    GLOBAL_TELEMETRY
        .set(Arc::new(service))
        .map_err(|_| anyhow!("Telemetry already initialized"))?;

    tracing::debug!("Telemetry service initialized successfully");
    Ok(())
}

/// Flush all pending telemetry data
/// This should be called before process exit
pub fn flush_telemetry() -> Result<()> {
    if let Some(telemetry) = GLOBAL_TELEMETRY.get() {
        telemetry.flush()?;
    }
    Ok(())
}

/// Track an event from Rust code
/// This is a fire-and-forget operation - errors are logged but not returned
/// Main JS thread only — reads env vars, racing env::set_var on other threads.
pub fn track_rust_event(event_name: impl Into<String>, parameters: HashMap<String, String>) {
    if let Some(telemetry) = GLOBAL_TELEMETRY.get() {
        if let Err(e) = telemetry.track_event_impl(event_name.into(), Some(parameters)) {
            tracing::trace!("Failed to track event: {}", e);
        }
    }
}

/// Get or create an analytics session ID from the database.
/// Reuses an existing session if the last activity was within 30 minutes,
/// otherwise creates a new session.
fn get_or_create_session_id(connection: &Arc<Mutex<NxDbConnection>>) -> Result<String> {
    let mut conn = connection
        .lock()
        .map_err(|e| anyhow!("Failed to lock database connection: {}", e))?;

    // Return session ID only if it exists and last activity was within 30 minutes
    let active_session = conn
        .query_row(
            &format!(
                "SELECT m1.value FROM metadata m1, metadata m2 \
                 WHERE m1.key = 'SESSION_ID' AND m2.key = 'SESSION_LAST_ACTIVITY' \
                 AND (strftime('%s', 'now') - strftime('%s', m2.value)) < {}",
                SESSION_TIMEOUT_SECS as i64
            ),
            [],
            |row| row.get::<_, String>(0),
        )
        .map_err(|e| anyhow!("Failed to query session: {}", e))?;

    let session_id = if let Some(id) = active_session {
        tracing::trace!("Reusing existing analytics session: {}", id);
        id
    } else {
        let id = uuid::Uuid::new_v4().to_string();
        tracing::trace!("Created new analytics session: {}", id);
        id
    };

    // Persist session ID and update activity timestamp
    persist_session_to_db(&mut conn, &session_id);

    Ok(session_id)
}

#[cfg(test)]
mod tests {
    use crate::db::initialize::initialize_db;

    use super::*;

    #[test]
    fn session_query_works_on_fresh_db() {
        let temp_dir = tempfile::tempdir().unwrap();
        let db_path = temp_dir.path().join("test.db");
        let conn = initialize_db(&db_path).unwrap();

        // The same query telemetry uses to find an active session.
        // If the metadata table is missing, this will fail with "no such table".
        let result: Option<String> = conn
            .query_row(
                &format!(
                    "SELECT m1.value FROM metadata m1, metadata m2 \
                     WHERE m1.key = 'SESSION_ID' AND m2.key = 'SESSION_LAST_ACTIVITY' \
                     AND (strftime('%s', 'now') - strftime('%s', m2.value)) < {}",
                    SESSION_TIMEOUT_SECS as i64
                ),
                [],
                |row| row.get::<_, String>(0),
            )
            .expect("Session query should succeed on a freshly initialized database");

        // No session yet, so result should be None
        assert!(result.is_none());
    }

    #[test]
    fn persist_and_retrieve_session() {
        let temp_dir = tempfile::tempdir().unwrap();
        let db_path = temp_dir.path().join("test.db");
        let mut conn = initialize_db(&db_path).unwrap();

        let session_id = "test-session-123";
        persist_session_to_db(&mut conn, session_id);

        // Now the session query should return the persisted session
        let result: Option<String> = conn
            .query_row(
                &format!(
                    "SELECT m1.value FROM metadata m1, metadata m2 \
                     WHERE m1.key = 'SESSION_ID' AND m2.key = 'SESSION_LAST_ACTIVITY' \
                     AND (strftime('%s', 'now') - strftime('%s', m2.value)) < {}",
                    SESSION_TIMEOUT_SECS as i64
                ),
                [],
                |row| row.get::<_, String>(0),
            )
            .expect("Session query should succeed");

        assert_eq!(result, Some(session_id.to_string()));
    }
}
