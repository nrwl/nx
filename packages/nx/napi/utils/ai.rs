use crate::native::utils::ai;

/// Detects which AI agent is running and returns its name.
/// Returns None if no agent is detected or when running inside the Nx daemon.
/// Filtering against supported agents should be done on the TypeScript side.
#[napi]
pub fn detect_ai_agent() -> Option<String> {
    ai::detect_ai_agent()
}

/// Detects if the current process is being run by an AI agent.
/// Always returns false when running inside the Nx daemon, since the daemon
/// is a long-lived process that should not inherit AI agent behavior from
/// the client that connected to it.
#[napi]
pub fn is_ai_agent() -> bool {
    ai::is_ai_agent()
}
