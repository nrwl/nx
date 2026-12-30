//! What a result depends on in the environment.

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::MAIN_SEPARATOR;

use super::to_json;
use crate::native::daemon_environment::is_reflected_daemon_env_var;
use crate::native::hasher::hash_array;

/// Set by the host for a traced worker, in utils/host-value.ts.
pub const PACKAGE_MANAGER_ENV: &str = "NX_PLUGIN_WORKER_PACKAGE_MANAGER";

/// Variables Nx sets for a session or a process, which no graph depends on.
const SESSION_VARS: [&str; 2] = ["NX_ANALYTICS_SESSION_ID", "NX_INVOCATION_ANCESTORS"];

/// The commits CI compares, which a plugin that reads them is keyed on by name.
const COMMIT_VARS: [&str; 2] = ["NX_BASE", "NX_HEAD"];

const DOT_ENV_VAR: &str = "NX_LOAD_DOT_ENV_FILES";

/// The environment variables a traced plugin read, or `all` when it enumerated them.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct EnvReads {
    pub names: Vec<String>,
    pub all: bool,
}

impl EnvReads {
    pub fn merge(&mut self, other: &EnvReads) {
        for name in &other.names {
            if !self.names.contains(name) {
                self.names.push(name.clone());
            }
        }
        self.all |= other.all;
    }

    pub fn needs_package_manager(&self) -> bool {
        self.names.iter().any(|name| name == PACKAGE_MANAGER_ENV)
    }
}

/// The host's environment when a call was made.
#[derive(Debug, Clone, Default)]
pub struct HostEnv {
    pub vars: BTreeMap<String, String>,
    /// Whether results are cached under it.
    pub enabled: bool,
}

/// How a key describes the environment.
pub(super) struct EnvScope<'a> {
    pub vars: &'a BTreeMap<String, String>,
    pub workspace_root: &'a str,
    /// A daemon's workers see only the client variables that reach the daemon.
    pub on_daemon: bool,
}

impl EnvScope<'_> {
    /// The `NX_*` variables any plugin may depend on through Nx itself, whose own
    /// reads while the worker starts are not recorded.
    pub fn nx(&self) -> Vec<String> {
        self.vars
            .iter()
            .filter(|(name, _)| {
                name.starts_with("NX_")
                    && !no_graph_uses(name)
                    && !SESSION_VARS.contains(&name.as_str())
                    && !COMMIT_VARS.contains(&name.as_str())
            })
            .map(|(name, value)| format!("{name}={}", self.without_root(value)))
            .collect()
    }

    /// The values of what the plugin read. `package_manager` is the JSON of the one
    /// the host passes to traced workers.
    pub fn read(&self, reads: &EnvReads, package_manager: Option<&str>) -> Vec<String> {
        let package_manager = || package_manager.unwrap_or("null").to_string();
        if reads.all {
            let mut inputs = vec![self.whole()];
            if reads.needs_package_manager() {
                inputs.push(package_manager());
            }
            return inputs;
        }
        let mut names: Vec<&String> = reads
            .names
            .iter()
            .filter(|name| {
                if self.on_daemon {
                    is_reflected_daemon_env_var(name.to_string())
                } else {
                    !no_graph_uses(name)
                }
            })
            .collect();
        names.sort_unstable();
        names.dedup();
        names
            .into_iter()
            .map(|name| {
                if name == PACKAGE_MANAGER_ENV {
                    return format!("{name}={}", package_manager());
                }
                let value = self.value(name).map(|value| self.without_root(value));
                to_json(&(name, value))
            })
            .collect()
    }

    /// Windows finds a variable whatever the case of its name.
    fn value(&self, name: &str) -> Option<&String> {
        let any_case = || {
            let mut vars = self.vars.iter();
            vars.find(|(known, _)| cfg!(windows) && known.eq_ignore_ascii_case(name))
                .map(|(_, value)| value)
        };
        self.vars.get(name).or_else(any_case)
    }

    fn whole(&self) -> String {
        let load_dot_env = match self.vars.get(DOT_ENV_VAR).map(String::as_str) {
            Some("false") => "false",
            _ => "true",
        };
        let vars = self.vars.iter().filter(|(name, _)| {
            *name != DOT_ENV_VAR
                && !SESSION_VARS.contains(&name.as_str())
                && !no_graph_uses(name)
                && (!self.on_daemon || is_reflected_daemon_env_var(name.to_string()))
        });
        hash_array(
            vars.map(|(name, value)| to_json(&(name, self.without_root(value))))
                .chain([load_dot_env.to_string()])
                .map(Some)
                .collect(),
        )
    }

    /// `value` with the workspace root named by a token, since Nx and its users set
    /// variables to paths in the checkout, which another checkout sets to its own.
    fn without_root(&self, value: &str) -> String {
        let native = replace_root(value, self.workspace_root);
        if MAIN_SEPARATOR == '/' {
            native
        } else {
            replace_root(&native, &self.workspace_root.replace(MAIN_SEPARATOR, "/"))
        }
    }
}

/// A path that only starts or ends with the same characters is another one.
fn replace_root(value: &str, root: &str) -> String {
    let joins = |c: char| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-');
    let mut replaced = String::with_capacity(value.len());
    let mut from = 0;
    for (at, _) in value.match_indices(root).filter(|_| !root.is_empty()) {
        let before = value[..at].chars().next_back();
        let after = value[at + root.len()..].chars().next();
        if !before.is_some_and(joins) && !after.is_some_and(joins) {
            replaced.push_str(&value[from..at]);
            replaced.push_str("{workspaceRoot}");
            from = at + root.len();
        }
    }
    replaced.push_str(&value[from..]);
    replaced
}

/// Whether Nx keeps `name`, its own variable, from the daemon as one no graph uses.
fn no_graph_uses(name: &str) -> bool {
    name.starts_with("NX_") && !is_reflected_daemon_env_var(name.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn vars(pairs: &[(&str, &str)]) -> BTreeMap<String, String> {
        pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect()
    }

    fn scope(vars: &BTreeMap<String, String>) -> EnvScope<'_> {
        EnvScope {
            vars,
            workspace_root: "/ws",
            on_daemon: false,
        }
    }

    fn names(names: &[&str]) -> EnvReads {
        EnvReads {
            names: names.iter().map(|n| n.to_string()).collect(),
            all: false,
        }
    }

    #[test]
    fn names_the_workspace_root_only_where_it_is_a_whole_path() {
        assert_eq!(
            replace_root("/ws:/ws/bin:/ws-2:/ws.old:/a/ws", "/ws"),
            "{workspaceRoot}:{workspaceRoot}/bin:/ws-2:/ws.old:/a/ws"
        );
    }

    #[test]
    fn keys_on_what_was_read_and_whether_it_was_set() {
        let unset = vars(&[("OTHER", "1")]);
        let empty = vars(&[("READ", ""), ("OTHER", "2")]);
        let set = vars(&[("READ", "1"), ("OTHER", "3")]);
        let read = |vars| scope(vars).read(&names(&["READ"]), None);

        assert_ne!(read(&unset), read(&empty));
        assert_ne!(read(&empty), read(&set));
        assert_eq!(read(&set), read(&vars(&[("READ", "1")])));
    }

    #[test]
    fn a_plugin_that_read_everything_is_keyed_on_everything_but_the_session() {
        let all = EnvReads {
            all: true,
            ..Default::default()
        };
        let read = |pairs: &[(&str, &str)]| scope(&vars(pairs)).read(&all, None);

        assert_ne!(read(&[("ANY", "1")]), read(&[("ANY", "2")]));
        assert_eq!(
            read(&[("ANY", "1"), ("NX_ANALYTICS_SESSION_ID", "a")]),
            read(&[("ANY", "1"), ("NX_LOAD_DOT_ENV_FILES", "true")])
        );
    }

    #[test]
    fn keys_on_the_package_manager_the_host_passes() {
        let vars = vars(&[]);
        let read = |pm| scope(&vars).read(&names(&[PACKAGE_MANAGER_ENV]), Some(pm));
        assert_ne!(read(r#"{"version":"1"}"#), read(r#"{"version":"2"}"#));
    }

    #[test]
    fn every_nx_variable_counts_except_session_and_commit_ones() {
        let vars = vars(&[
            ("NX_BASE", "abc"),
            ("NX_INVOCATION_ANCESTORS", "1"),
            ("NX_SOME_FLAG", "/ws/x"),
            ("OTHER", "1"),
        ]);
        assert_eq!(scope(&vars).nx(), ["NX_SOME_FLAG={workspaceRoot}/x"]);
    }
}
