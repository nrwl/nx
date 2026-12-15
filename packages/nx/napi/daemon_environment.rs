use std::collections::HashMap;

use crate::native::daemon_environment::{self, daemon_env, daemon_spawn_env, defined};

/// Whether a client's value for `key` is reflected into the daemon. Required
/// settings are not: the daemon pins them itself.
#[napi]
pub fn is_reflected_daemon_env_var(key: String) -> bool {
    daemon_environment::is_reflected_daemon_env_var(key)
}

/// `daemon_env` over `process.env`.
#[napi(js_name = "daemonEnv")]
pub fn daemon_env_napi(
    #[napi(ts_arg_type = "NodeJS.ProcessEnv")] env: HashMap<String, Option<String>>,
) -> HashMap<String, String> {
    daemon_env(&defined(env))
}

/// `daemon_spawn_env` over `process.env`.
#[napi(js_name = "daemonSpawnEnv")]
pub fn daemon_spawn_env_napi(
    #[napi(ts_arg_type = "NodeJS.ProcessEnv")] env: HashMap<String, Option<String>>,
) -> HashMap<String, String> {
    daemon_spawn_env(&defined(env))
}
