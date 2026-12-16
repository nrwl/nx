//! The Nx Console and AI-agent setup statuses the client prompts from. Each
//! is computed in the background and cached, so no request waits on it.
//! Mirrors `handle-nx-console` and `handle-configure-ai-agents`.

use std::collections::HashMap;
use std::sync::Arc;

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};

use crate::ide::install::{can_install_nx_console, install_nx_console};
use crate::ide::preferences::NxConsolePreferences;
use crate::ipc::framing::Format;
use crate::ipc::serde_value::from_value;
use crate::ipc::value::DaemonValue;

use super::state::State;
use super::{log, reply};

pub const TYPES: [&str; 4] = [
    "GET_NX_CONSOLE_STATUS",
    "SET_NX_CONSOLE_PREFERENCE_AND_INSTALL",
    "GET_CONFIGURE_AI_AGENTS_STATUS",
    "RESET_CONFIGURE_AI_AGENTS_STATUS",
];

#[derive(Default)]
pub struct Prompts {
    console: Mutex<Background<bool>>,
    agents: Mutex<Background<AgentsStatus>>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AgentsStatus {
    fully_configured_agents: Vec<Agent>,
    outdated_agents: Vec<Agent>,
    partially_configured_agents: Vec<Agent>,
    non_configured_agents: Vec<Agent>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Agent {
    name: String,
    display_name: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ConsoleStatus {
    should_prompt: bool,
}

#[derive(Serialize)]
struct Installed {
    installed: bool,
}

#[derive(Serialize)]
struct Success {
    success: bool,
}

/// A value computed off the request path. A reset discards a computation
/// already running, so its result never lands.
struct Background<T> {
    value: Option<T>,
    computing: bool,
    epoch: u64,
}

impl<T> Default for Background<T> {
    fn default() -> Self {
        Self {
            value: None,
            computing: false,
            epoch: 0,
        }
    }
}

enum Lookup<T> {
    Ready(T),
    /// The caller starts the computation, tagged with this epoch.
    Start(u64),
    Running,
}

impl<T: Clone> Background<T> {
    fn lookup(&mut self) -> Lookup<T> {
        if let Some(value) = &self.value {
            return Lookup::Ready(value.clone());
        }
        if self.computing {
            return Lookup::Running;
        }
        self.computing = true;
        Lookup::Start(self.epoch)
    }

    /// Records the result of a computation started at `epoch`. `None` leaves
    /// nothing cached, so the next lookup computes again. Returns false when a
    /// reset discarded the computation.
    fn finish(&mut self, epoch: u64, value: Option<T>) -> bool {
        if epoch != self.epoch {
            return false;
        }
        self.value = value;
        self.computing = false;
        true
    }

    /// Sets the value, discarding a computation already running.
    fn set(&mut self, value: T) {
        self.reset();
        self.value = Some(value);
    }

    fn reset(&mut self) {
        self.value = None;
        self.computing = false;
        self.epoch += 1;
    }
}

/// Answers `kind`, one of `TYPES`.
pub async fn handle(
    state: &Arc<State>,
    id: u32,
    kind: &str,
    message: DaemonValue,
    format: Format,
) -> anyhow::Result<Vec<u8>> {
    let prompts = &state.prompts;
    match kind {
        "GET_NX_CONSOLE_STATUS" => {
            let lookup = prompts.console.lock().lookup();
            let should_prompt = match lookup {
                Lookup::Ready(should_prompt) => should_prompt,
                Lookup::Start(epoch) => {
                    let state = Arc::clone(state);
                    let env = state.request_env(id);
                    tokio::spawn(async move {
                        let should_prompt =
                            match tokio::task::spawn_blocking(move || console_status(&env)).await {
                                Ok(should_prompt) => Some(should_prompt),
                                Err(e) => {
                                    log(format!("[NX-CONSOLE]: The status check failed: {e}"));
                                    None
                                }
                            };
                        state.prompts.console.lock().finish(epoch, should_prompt);
                    });
                    false
                }
                Lookup::Running => false,
            };
            reply::encode(&ConsoleStatus { should_prompt }, format)
        }
        "SET_NX_CONSOLE_PREFERENCE_AND_INSTALL" => {
            #[derive(Deserialize)]
            struct Set {
                preference: bool,
            }
            let Set { preference } = from_value(&message)?;
            // The user answered, so they are not asked again, whatever a
            // check already running finds.
            prompts.console.lock().set(false);
            let env = state.request_env(id);
            let installed =
                tokio::task::spawn_blocking(move || set_console_preference(preference, &env))
                    .await??;
            reply::encode(&Installed { installed }, format)
        }
        "GET_CONFIGURE_AI_AGENTS_STATUS" => {
            let lookup = prompts.agents.lock().lookup();
            let status = match lookup {
                Lookup::Ready(status) => status,
                Lookup::Start(epoch) => {
                    let state = Arc::clone(state);
                    tokio::spawn(async move {
                        let status = agents_status(&state).await;
                        if !state.prompts.agents.lock().finish(epoch, status) {
                            log("[AI-AGENTS]: Discarding a status computed before a reset");
                        }
                    });
                    AgentsStatus::default()
                }
                Lookup::Running => AgentsStatus::default(),
            };
            reply::encode(&status, format)
        }
        "RESET_CONFIGURE_AI_AGENTS_STATUS" => {
            prompts.agents.lock().reset();
            log("[AI-AGENTS]: Reset the agent configuration status");
            reply::encode(&Success { success: true }, format)
        }
        _ => anyhow::bail!("{kind} is not a prompt status request"),
    }
}

fn console_status(env: &HashMap<String, String>) -> bool {
    let Some(home) = std::env::home_dir() else {
        return false;
    };
    let mut preferences = NxConsolePreferences::new(home);
    let can_install = futures::executor::block_on(can_install_nx_console(env));
    match console_action(preferences.get_auto_install_preference(), can_install) {
        ConsoleAction::Prompt => true,
        ConsoleAction::Skip => false,
        ConsoleAction::OptOut => {
            preferences.set_auto_install_preference(false);
            false
        }
    }
}

#[derive(Debug, PartialEq)]
enum ConsoleAction {
    Prompt,
    Skip,
    /// The user opted in but no longer has Nx Console, so they uninstalled it.
    OptOut,
}

fn console_action(preference: Option<bool>, can_install: bool) -> ConsoleAction {
    match (preference, can_install) {
        (Some(true), true) => ConsoleAction::OptOut,
        (None, true) => ConsoleAction::Prompt,
        _ => ConsoleAction::Skip,
    }
}

fn set_console_preference(preference: bool, env: &HashMap<String, String>) -> anyhow::Result<bool> {
    let home = std::env::home_dir()
        .ok_or_else(|| anyhow::anyhow!("No home directory to save the preference in"))?;
    NxConsolePreferences::new(home).set_auto_install_preference(preference);
    Ok(preference && futures::executor::block_on(install_nx_console(env)))
}

/// The workspace's own `getAgentConfigurations`, run by the host because it
/// dry-runs the `set-up-ai-agents` generator. `None` when the host failed, so
/// the next request asks again.
async fn agents_status(state: &Arc<State>) -> Option<AgentsStatus> {
    let status = state
        .call_host("AI_AGENTS_STATUS", DaemonValue::Null)
        .await
        .and_then(|value| Ok(from_value::<AgentsStatus>(&value)?));
    match status {
        Ok(status) => {
            log(format!(
                "[AI-AGENTS]: {} fully configured, {} outdated, {} non-configured",
                status.fully_configured_agents.len(),
                status.outdated_agents.len(),
                status.non_configured_agents.len()
            ));
            Some(status)
        }
        Err(e) => {
            log(format!(
                "[AI-AGENTS]: Error computing agent configuration status: {e:#}"
            ));
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_reset_discards_the_computation_already_running() {
        let mut background = Background::<u32>::default();
        let Lookup::Start(first) = background.lookup() else {
            panic!("the first lookup starts a computation");
        };
        assert!(matches!(background.lookup(), Lookup::Running));

        background.reset();
        let Lookup::Start(second) = background.lookup() else {
            panic!("a reset lookup starts a new computation");
        };
        assert!(!background.finish(first, Some(1)));
        assert!(matches!(background.lookup(), Lookup::Running));

        assert!(background.finish(second, Some(2)));
        assert!(matches!(background.lookup(), Lookup::Ready(2)));
    }

    #[test]
    fn a_set_value_outlives_the_computation_already_running() {
        let mut background = Background::<bool>::default();
        let Lookup::Start(epoch) = background.lookup() else {
            panic!("the first lookup starts a computation");
        };
        background.set(false);
        assert!(!background.finish(epoch, Some(true)));
        assert!(matches!(background.lookup(), Lookup::Ready(false)));
    }

    #[test]
    fn a_failed_computation_runs_again() {
        let mut background = Background::<u32>::default();
        let Lookup::Start(epoch) = background.lookup() else {
            panic!("the first lookup starts a computation");
        };
        background.finish(epoch, None);
        assert!(matches!(background.lookup(), Lookup::Start(_)));
    }

    #[test]
    fn prompts_only_a_user_who_never_answered_and_can_install() {
        assert_eq!(console_action(None, true), ConsoleAction::Prompt);
        assert_eq!(console_action(None, false), ConsoleAction::Skip);
        assert_eq!(console_action(Some(false), true), ConsoleAction::Skip);
        assert_eq!(console_action(Some(true), false), ConsoleAction::Skip);
    }

    #[test]
    fn a_user_who_uninstalled_nx_console_is_opted_out() {
        assert_eq!(console_action(Some(true), true), ConsoleAction::OptOut);
    }
}
