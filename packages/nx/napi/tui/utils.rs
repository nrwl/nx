use nx_core::tui::utils;

/// The single duration formatter — used by the task list, terminal report, and TUI
/// popup. Exposed to JS as `formatDuration` so all three share one implementation.
/// 0 (or sub-millisecond) → "<1ms", then "470ms", "13.4s", "1m 30s".
#[napi(js_name = "formatDuration")]
pub fn format_duration(ms: f64) -> String {
    utils::format_duration(ms)
}
