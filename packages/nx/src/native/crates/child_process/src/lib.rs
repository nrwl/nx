//! The processes tasks run in

mod command;
#[cfg(windows)]
mod create_process;
pub mod frame;
#[cfg(not(target_arch = "wasm32"))]
pub mod node_fork;
#[cfg(windows)]
pub mod pipe_security;
#[cfg(unix)]
pub mod plain_child;
#[cfg(windows)]
#[path = "plain_child_windows.rs"]
pub mod plain_child;
#[cfg(any(windows, test))]
mod windows_args;

pub use command::{Command, Output};
#[cfg(target_arch = "wasm32")]
pub use command::{WasmRunner, set_wasm_runner};

use std::collections::HashMap;

/// `env` as Node spawns it on Windows: of keys that differ only in case, the
/// first in sorted order
pub fn windows_env(env: &HashMap<String, String>) -> HashMap<String, String> {
    let mut entries: Vec<_> = env.iter().collect();
    entries.sort_unstable_by(|a, b| a.0.cmp(b.0));
    let mut seen = std::collections::HashSet::new();
    entries
        .into_iter()
        .filter(|(key, _)| seen.insert(key.to_uppercase()))
        .map(|(key, value)| (key.clone(), value.clone()))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_env_keeps_the_first_of_keys_that_differ_in_case() {
        let env = HashMap::from([
            ("Path".to_string(), "b".to_string()),
            ("PATH".to_string(), "a".to_string()),
            ("path".to_string(), "c".to_string()),
            ("Other".to_string(), "o".to_string()),
        ]);
        assert_eq!(
            windows_env(&env),
            HashMap::from([
                ("PATH".to_string(), "a".to_string()),
                ("Other".to_string(), "o".to_string()),
            ])
        );
    }
}
