//! What the clients waiting on the graph see while it builds: the spinner
//! text `trackGraphHooks` in `build-project-graph-native.ts` reports, and the
//! lines plugins log. Both go to the clients `State::graph_waiters` holds, as
//! the TS daemon sends them to the graph-construction topic.

use std::sync::{Arc, Weak};

use indexmap::IndexMap;
use parking_lot::Mutex;
use serde_json::json;

use crate::daemon::messages::EmitLogLevel;
use crate::project_graph::assemble::GraphHook;
use crate::project_graph::engine::graph::BuildProgress;
use crate::project_graph::engine::registry::RegisteredPlugin;

use super::frame;
use super::reply;
use super::state::{ClientOut, State};

const HOOKS: [GraphHook; 3] = [
    GraphHook::CreateNodes,
    GraphHook::CreateDependencies,
    GraphHook::CreateMetadata,
];

pub struct GraphProgress {
    state: Weak<State>,
    tracker: Mutex<Tracker>,
}

/// The hooks still running, by plugin, counted since nx.json may configure
/// one plugin more than once.
#[derive(Default)]
struct Tracker {
    pending: [IndexMap<String, usize>; 3],
    open: Option<usize>,
}

impl GraphProgress {
    pub fn new(state: Weak<State>) -> Arc<Self> {
        Arc::new(Self {
            state,
            tracker: Mutex::new(Tracker::default()),
        })
    }

    fn broadcast(&self, messages: Vec<String>) {
        let Some(state) = self.state.upgrade() else {
            return;
        };
        for message in messages {
            send_to_waiters(
                &state,
                &json!({"type": "UPDATE_PROGRESS_MESSAGE", "message": message}),
            );
        }
    }
}

impl BuildProgress for GraphProgress {
    fn plugins_ready(&self, plugins: &[Arc<RegisteredPlugin>]) {
        let mut tracker = self.tracker.lock();
        *tracker = Tracker::default();
        for plugin in plugins {
            let has = [
                plugin.create_nodes_pattern.is_some(),
                plugin.has_create_dependencies,
                plugin.has_create_metadata,
            ];
            for (index, has) in has.into_iter().enumerate() {
                if has {
                    *tracker.pending[index]
                        .entry(plugin.name.clone())
                        .or_default() += 1;
                }
            }
        }
        let mut messages = tracker.start(0);
        messages.extend(tracker.settle(0));
        drop(tracker);
        self.broadcast(messages);
    }

    fn hook_settled(&self, hook: GraphHook, plugin: &str) {
        let index = HOOKS.iter().position(|h| *h == hook).unwrap_or(0);
        let mut tracker = self.tracker.lock();
        match tracker.pending[index].get_mut(plugin) {
            Some(left) if *left > 1 => *left -= 1,
            _ => {
                tracker.pending[index].shift_remove(plugin);
            }
        }
        let mut messages = Vec::new();
        if tracker.open.is_some() {
            messages.push(tracker.text(index));
        }
        messages.extend(tracker.settle(index));
        drop(tracker);
        self.broadcast(messages);
    }

    fn finished(&self) {
        self.tracker.lock().open = None;
    }
}

impl Tracker {
    /// Opens `index`'s phase, and the message its spinner starts with. The TS
    /// path shows no metadata spinner without metadata hooks.
    fn start(&mut self, index: usize) -> Vec<String> {
        if index == 2 && self.pending[index].is_empty() {
            self.open = None;
            return vec![];
        }
        self.open = Some(index);
        vec![self.text(index)]
    }

    /// Moves on from `index` once none of its hooks are running.
    fn settle(&mut self, index: usize) -> Vec<String> {
        if !self.pending[index].is_empty() {
            return vec![];
        }
        self.open = None;
        let next = index + 1;
        if next == HOOKS.len() {
            return vec![];
        }
        let mut messages = self.start(next);
        messages.extend(self.settle(next));
        messages
    }

    fn text(&self, index: usize) -> String {
        let action = match HOOKS[index] {
            GraphHook::CreateNodes => "Creating project graph nodes",
            GraphHook::CreateDependencies => "Creating project graph dependencies",
            GraphHook::CreateMetadata => "Creating project metadata",
        };
        plugin_progress_text(action, self.pending[index].keys().map(String::as_str))
    }
}

/// `formatPluginProgressText`.
fn plugin_progress_text<'a>(
    action: &str,
    plugins: impl ExactSizeIterator<Item = &'a str>,
) -> String {
    match plugins.len() {
        0 => String::new(),
        1 => format!(
            "{action} with {}",
            plugins.into_iter().next().unwrap_or_default()
        ),
        count => std::iter::once(format!("{action} with {count} plugins"))
            .chain(plugins.map(|plugin| format!("  - {plugin}")))
            .collect::<Vec<_>>()
            .join("\n"),
    }
}

/// A line a plugin logged while the graph builds.
pub fn plugin_log(state: &State, level: EmitLogLevel, message: &str) {
    send_to_waiters(
        state,
        &json!({"type": "EMIT_LOG", "message": message, "level": level}),
    );
}

fn send_to_waiters(state: &State, payload: &serde_json::Value) {
    let waiters = state.graph_waiters();
    if waiters.is_empty() {
        return;
    }
    if let Ok(push) = reply::encode(payload) {
        let push = frame(&push);
        for id in waiters {
            state.write_to_client(id, ClientOut::Bytes(push.clone()));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tracker(nodes: &[&str], dependencies: &[&str]) -> Tracker {
        let mut tracker = Tracker::default();
        for plugin in nodes {
            *tracker.pending[0].entry(plugin.to_string()).or_default() += 1;
        }
        for plugin in dependencies {
            *tracker.pending[1].entry(plugin.to_string()).or_default() += 1;
        }
        tracker
    }

    #[test]
    fn formats_like_format_plugin_progress_text() {
        assert_eq!(plugin_progress_text("Doing", [].into_iter()), "");
        assert_eq!(
            plugin_progress_text("Doing", ["a"].into_iter()),
            "Doing with a"
        );
        assert_eq!(
            plugin_progress_text("Doing", ["a", "b"].into_iter()),
            "Doing with 2 plugins\n  - a\n  - b"
        );
    }

    #[test]
    fn moves_through_the_phases_as_hooks_settle() {
        let mut tracker = tracker(&["a", "b"], &["a"]);
        assert_eq!(
            tracker.start(0),
            ["Creating project graph nodes with 2 plugins\n  - a\n  - b"]
        );
        tracker.pending[0].shift_remove("a");
        assert_eq!(tracker.text(0), "Creating project graph nodes with b");
        assert!(tracker.settle(0).is_empty());
        tracker.pending[0].shift_remove("b");
        // Nodes done: dependencies open; metadata has no hooks, so no spinner.
        assert_eq!(
            tracker.settle(0),
            ["Creating project graph dependencies with a"]
        );
        tracker.pending[1].shift_remove("a");
        assert!(tracker.settle(1).is_empty());
        assert_eq!(tracker.open, None);
    }
}
