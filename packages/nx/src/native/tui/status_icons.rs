use ratatui::{
    style::{Modifier, Style},
    text::Span,
};

use crate::native::tui::components::tasks_list::TaskStatus;
use crate::native::tui::lifecycle::BatchStatus;
use crate::native::tui::theme::THEME;

pub(crate) const TICK: &str = "✔";
pub(crate) const CROSS: &str = "✖";
pub(crate) const SQUARE: &str = "◼";
pub(crate) const NEXT_TRACK: &str = "⏭";

/// Throbber animation characters for running/in-progress status: cli-spinners' `dots`
pub(crate) const THROBBER_CHARS: [&str; 10] = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

/// Returns a status icon span for the given task status and throbber counter.
/// This is used consistently across the TUI for status visualization.
pub fn get_status_icon(status: TaskStatus, throbber_counter: usize) -> Span<'static> {
    match status {
        TaskStatus::Success
        | TaskStatus::LocalCacheKeptExisting
        | TaskStatus::LocalCache
        | TaskStatus::RemoteCache => Span::styled(
            format!("  {TICK}  "),
            Style::default()
                .fg(THEME.success)
                .add_modifier(Modifier::BOLD),
        ),
        TaskStatus::Failure => Span::styled(
            format!("  {CROSS}  "),
            Style::default()
                .fg(THEME.error)
                .add_modifier(Modifier::BOLD),
        ),
        TaskStatus::Skipped => Span::styled(
            format!("  {NEXT_TRACK}  "),
            Style::default()
                .fg(THEME.warning)
                .add_modifier(Modifier::BOLD),
        ),
        TaskStatus::InProgress | TaskStatus::Shared => {
            let throbber_char = THROBBER_CHARS[throbber_counter % THROBBER_CHARS.len()];
            Span::styled(
                format!("  {}  ", throbber_char),
                Style::default().fg(THEME.info).add_modifier(Modifier::BOLD),
            )
        }
        TaskStatus::Stopped => Span::styled(
            format!("  {SQUARE}  "),
            Style::default()
                .fg(THEME.secondary_fg)
                .add_modifier(Modifier::BOLD),
        ),
        TaskStatus::NotStarted => Span::styled(
            "  ·  ",
            Style::default()
                .fg(THEME.secondary_fg)
                .add_modifier(Modifier::BOLD),
        ),
    }
}

/// Returns the status character for a batch status.
pub fn get_batch_status_char(status: BatchStatus, throbber_counter: usize) -> &'static str {
    match status {
        BatchStatus::Running => THROBBER_CHARS[throbber_counter % THROBBER_CHARS.len()],
        BatchStatus::Success => TICK,
        BatchStatus::Failure => CROSS,
    }
}

/// Returns the status character for a task status.
pub fn get_status_char(status: TaskStatus, throbber_counter: usize) -> &'static str {
    match status {
        TaskStatus::Success
        | TaskStatus::LocalCacheKeptExisting
        | TaskStatus::LocalCache
        | TaskStatus::RemoteCache => TICK,
        TaskStatus::Failure => CROSS,
        TaskStatus::Skipped => NEXT_TRACK,
        TaskStatus::InProgress | TaskStatus::Shared => {
            THROBBER_CHARS[throbber_counter % THROBBER_CHARS.len()]
        }
        TaskStatus::Stopped => SQUARE,
        TaskStatus::NotStarted => "·",
    }
}

/// Returns the appropriate style for a status icon.
pub fn get_status_style(status: TaskStatus) -> Style {
    match status {
        TaskStatus::Success
        | TaskStatus::LocalCacheKeptExisting
        | TaskStatus::LocalCache
        | TaskStatus::RemoteCache => Style::default()
            .fg(THEME.success)
            .add_modifier(Modifier::BOLD),
        TaskStatus::Failure => Style::default()
            .fg(THEME.error)
            .add_modifier(Modifier::BOLD),
        TaskStatus::Skipped => Style::default()
            .fg(THEME.warning)
            .add_modifier(Modifier::BOLD),
        TaskStatus::InProgress | TaskStatus::Shared => {
            Style::default().fg(THEME.info).add_modifier(Modifier::BOLD)
        }
        TaskStatus::Stopped | TaskStatus::NotStarted => Style::default()
            .fg(THEME.secondary_fg)
            .add_modifier(Modifier::BOLD),
    }
}
