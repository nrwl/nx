//! When an isolated plugin's worker may shut down, as
//! `isolation/plugin-lifecycle-manager.ts` decides it. A phase session starts
//! when a caller enters the first hook the plugin registers in a phase and
//! ends when it leaves the last one. The worker may stop once no session is
//! open and no later phase has hooks.

use std::collections::HashMap;

#[napi(string_enum = "camelCase")]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, strum::IntoStaticStr, strum::EnumString)]
#[strum(serialize_all = "camelCase")]
pub enum PluginHook {
    CreateNodes,
    CreateDependencies,
    CreateMetadata,
    PreTasksExecution,
    PostTasksExecution,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, strum::IntoStaticStr, strum::EnumString)]
#[strum(serialize_all = "kebab-case")]
pub enum PluginPhase {
    Graph,
    PreTask,
    PostTask,
}

const HOOKS_BY_PHASE: [(PluginPhase, &[PluginHook]); 3] = [
    (
        PluginPhase::Graph,
        &[
            PluginHook::CreateNodes,
            PluginHook::CreateDependencies,
            PluginHook::CreateMetadata,
        ],
    ),
    (PluginPhase::PreTask, &[PluginHook::PreTasksExecution]),
    (PluginPhase::PostTask, &[PluginHook::PostTasksExecution]),
];

impl PluginHook {
    pub fn phase(self) -> PluginPhase {
        HOOKS_BY_PHASE
            .iter()
            .find(|(_, hooks)| hooks.contains(&self))
            .map(|(phase, _)| *phase)
            .expect("every hook has a phase")
    }

    pub fn name(self) -> &'static str {
        self.into()
    }
}

impl PluginPhase {
    fn name(self) -> &'static str {
        self.into()
    }
}

#[derive(Debug)]
pub struct Lifecycle {
    /// Phases with a registered hook, in phase order, with those hooks.
    registered: Vec<(PluginPhase, Vec<PluginHook>)>,
    sessions: HashMap<PluginPhase, usize>,
}

impl Lifecycle {
    pub fn new(hooks: &[PluginHook]) -> Self {
        let registered: Vec<_> = HOOKS_BY_PHASE
            .iter()
            .filter_map(|(phase, phase_hooks)| {
                let in_phase: Vec<_> = phase_hooks
                    .iter()
                    .copied()
                    .filter(|hook| hooks.contains(hook))
                    .collect();
                (!in_phase.is_empty()).then_some((*phase, in_phase))
            })
            .collect();
        let sessions = registered.iter().map(|(phase, _)| (*phase, 0)).collect();
        Self {
            registered,
            sessions,
        }
    }

    fn hooks_in(&self, phase: PluginPhase) -> Option<&[PluginHook]> {
        self.registered
            .iter()
            .find(|(p, _)| *p == phase)
            .map(|(_, hooks)| hooks.as_slice())
    }

    fn not_registered(&self, hook: PluginHook) -> String {
        let phases: Vec<_> = self.registered.iter().map(|(p, _)| p.name()).collect();
        format!(
            "Hook \"{}\" is not registered for this plugin. Registered phases: {}",
            hook.name(),
            phases.join(", ")
        )
    }

    /// A standalone call opens a session of its own, for a hook whose phase's
    /// other hooks will not follow.
    pub fn enter(&mut self, hook: PluginHook, standalone: bool) -> Result<(), String> {
        let phase = hook.phase();
        let first = match self.hooks_in(phase) {
            Some(hooks) if hooks.contains(&hook) => hooks[0],
            _ => return Err(self.not_registered(hook)),
        };
        if standalone || hook == first {
            *self.sessions.entry(phase).or_default() += 1;
        }
        Ok(())
    }

    /// Whether the worker should shut down now that `hook` returned.
    pub fn exit(&mut self, hook: PluginHook, standalone: bool) -> Result<bool, String> {
        let phase = hook.phase();
        let Some(hooks) = self.hooks_in(phase) else {
            return Err(self.not_registered(hook));
        };
        if !standalone && hooks.last() != Some(&hook) {
            return Ok(false);
        }
        let count = self.sessions.entry(phase).or_default();
        if *count == 0 {
            return Err(format!(
                "Mismatched exitHook call for phase \"{}\". No active sessions.",
                phase.name()
            ));
        }
        *count -= 1;
        Ok(*count == 0 && self.is_last_registered_phase(phase))
    }

    /// A plugin with no graph hooks is not needed until tasks run.
    pub fn should_shutdown_immediately(&self) -> bool {
        self.hooks_in(PluginPhase::Graph).is_none()
    }

    fn is_last_registered_phase(&self, phase: PluginPhase) -> bool {
        self.registered.last().is_some_and(|(p, _)| *p == phase)
    }

    /// Closes the session of a caller that abandoned `phase` after
    /// `last_completed`, unless that hook was the phase's last, which already
    /// closed it. Returns whether the worker should shut down.
    pub fn notify_phase_aborted(&mut self, phase: PluginPhase, last_completed: PluginHook) -> bool {
        let Some(hooks) = self.hooks_in(phase) else {
            return false;
        };
        match hooks.iter().position(|h| *h == last_completed) {
            Some(index) if index != hooks.len() - 1 => {}
            _ => return false,
        }
        let count = self.sessions.entry(phase).or_default();
        if *count == 0 {
            return false;
        }
        *count -= 1;
        *count == 0 && self.is_last_registered_phase(phase)
    }

    #[cfg(test)]
    fn sessions(&self, phase: PluginPhase) -> usize {
        self.sessions.get(&phase).copied().unwrap_or(0)
    }
}

#[cfg(test)]
mod tests {
    use super::PluginHook::*;
    use super::*;

    #[test]
    fn a_graph_only_plugin_shuts_down_after_its_last_graph_hook() {
        let mut lifecycle = Lifecycle::new(&[CreateNodes, CreateDependencies]);
        lifecycle.enter(CreateNodes, false).unwrap();
        assert_eq!(lifecycle.exit(CreateNodes, false), Ok(false));
        lifecycle.enter(CreateDependencies, false).unwrap();
        assert_eq!(lifecycle.exit(CreateDependencies, false), Ok(true));
    }

    #[test]
    fn a_plugin_with_task_hooks_stays_up_after_the_graph() {
        let mut lifecycle = Lifecycle::new(&[CreateNodes, PostTasksExecution]);
        lifecycle.enter(CreateNodes, false).unwrap();
        assert_eq!(lifecycle.exit(CreateNodes, false), Ok(false));
        lifecycle.enter(PostTasksExecution, false).unwrap();
        assert_eq!(lifecycle.exit(PostTasksExecution, false), Ok(true));
    }

    #[test]
    fn overlapping_sessions_wait_for_the_last_caller() {
        let mut lifecycle = Lifecycle::new(&[CreateNodes]);
        lifecycle.enter(CreateNodes, false).unwrap();
        lifecycle.enter(CreateNodes, false).unwrap();
        assert_eq!(lifecycle.sessions(PluginPhase::Graph), 2);
        assert_eq!(lifecycle.exit(CreateNodes, false), Ok(false));
        assert_eq!(lifecycle.exit(CreateNodes, false), Ok(true));
    }

    #[test]
    fn refuses_hooks_the_plugin_did_not_register() {
        let mut lifecycle = Lifecycle::new(&[CreateNodes]);
        assert_eq!(
            lifecycle.enter(CreateMetadata, false),
            Err(
                "Hook \"createMetadata\" is not registered for this plugin. Registered phases: graph"
                    .into()
            )
        );
        assert!(lifecycle.exit(PreTasksExecution, false).is_err());
    }

    #[test]
    fn refuses_an_exit_without_an_entry() {
        let mut lifecycle = Lifecycle::new(&[CreateNodes]);
        assert_eq!(
            lifecycle.exit(CreateNodes, false),
            Err("Mismatched exitHook call for phase \"graph\". No active sessions.".into())
        );
    }

    #[test]
    fn shuts_down_immediately_without_graph_hooks() {
        assert!(Lifecycle::new(&[PreTasksExecution]).should_shutdown_immediately());
        assert!(!Lifecycle::new(&[CreateMetadata]).should_shutdown_immediately());
    }

    #[test]
    fn an_aborted_phase_closes_only_an_open_session() {
        let mut lifecycle = Lifecycle::new(&[CreateNodes, CreateDependencies]);
        lifecycle.enter(CreateNodes, false).unwrap();
        lifecycle.exit(CreateNodes, false).unwrap();
        assert!(lifecycle.notify_phase_aborted(PluginPhase::Graph, CreateNodes));
        assert_eq!(lifecycle.sessions(PluginPhase::Graph), 0);

        // The last hook already closed its session.
        lifecycle.enter(CreateNodes, false).unwrap();
        lifecycle.enter(CreateDependencies, false).unwrap();
        lifecycle.exit(CreateDependencies, false).unwrap();
        assert!(!lifecycle.notify_phase_aborted(PluginPhase::Graph, CreateDependencies));
        assert!(!lifecycle.notify_phase_aborted(PluginPhase::PreTask, CreateNodes));
    }

    #[test]
    fn a_standalone_call_opens_and_closes_its_own_session() {
        let mut lifecycle = Lifecycle::new(&[CreateNodes, CreateDependencies, CreateMetadata]);
        lifecycle.enter(CreateNodes, true).unwrap();
        assert_eq!(lifecycle.sessions(PluginPhase::Graph), 1);
        assert_eq!(lifecycle.exit(CreateNodes, true), Ok(true));
        assert_eq!(lifecycle.sessions(PluginPhase::Graph), 0);

        lifecycle.enter(CreateDependencies, true).unwrap();
        assert_eq!(lifecycle.sessions(PluginPhase::Graph), 1);
        assert_eq!(lifecycle.exit(CreateDependencies, true), Ok(true));
    }

    #[test]
    fn a_standalone_call_leaves_another_session_open() {
        let mut lifecycle = Lifecycle::new(&[CreateNodes, CreateDependencies]);
        lifecycle.enter(CreateNodes, false).unwrap();
        lifecycle.exit(CreateNodes, false).unwrap();
        lifecycle.enter(CreateNodes, true).unwrap();
        assert_eq!(lifecycle.exit(CreateNodes, true), Ok(false));
        assert_eq!(lifecycle.sessions(PluginPhase::Graph), 1);
        lifecycle.enter(CreateDependencies, false).unwrap();
        assert_eq!(lifecycle.exit(CreateDependencies, false), Ok(true));
    }

    #[test]
    fn a_standalone_call_keeps_a_worker_a_later_phase_needs() {
        let mut lifecycle = Lifecycle::new(&[CreateNodes, CreateDependencies, PostTasksExecution]);
        lifecycle.enter(CreateNodes, true).unwrap();
        assert_eq!(lifecycle.exit(CreateNodes, true), Ok(false));
        assert_eq!(lifecycle.sessions(PluginPhase::Graph), 0);
    }
}
