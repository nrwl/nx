//! Whether this process uses the daemon: `DaemonEnablement.enabled()` of
//! `daemon/client/enablement.ts` for the native client, and the per-process
//! switch both clients read

use std::fs;
use std::path::Path;

use napi::bindgen_prelude::Function;
use parking_lot::Mutex;
use serde_json::Value;

use crate::native::utils::ci::is_ci;
use crate::native::utils::socket_path::workspace_data_directory;

/// Why the daemon is off for this process, once something turned it off
static DISABLED_FOR_THIS_PROCESS: Mutex<Option<String>> = Mutex::new(None);

/// What `daemon_enabled` decided last. The native client keeps no copy and reads this one.
static DECIDED: Mutex<Option<DaemonEnablementResult>> = Mutex::new(None);

/// Turns the daemon off for this process only, leaving no marker behind.
/// For a cause in the environment, not the workspace: a sandbox refusing the
/// socket says nothing about the next run, which the marker would turn off too.
#[napi]
pub fn disable_daemon_for_this_process(reason: String) {
    *DISABLED_FOR_THIS_PROCESS.lock() = Some(reason);
}

#[napi]
pub fn is_daemon_disabled_for_this_process() -> bool {
    DISABLED_FOR_THIS_PROCESS.lock().is_some()
}

/// What takes Node's module resolution to work out
#[napi(object, object_to_js = false)]
pub struct DaemonEnablementFacts {
    /// `isNxVersionMismatch()`
    pub version_mismatch: bool,
    /// `useDaemonProcess` of `readNxJson()`, which follows `extends`
    #[napi(ts_type = "unknown")]
    pub use_daemon_process: Option<Value>,
}

#[derive(Clone)]
struct DaemonEnablementResult {
    enabled: bool,
    /// The on-disk marker's reason, when the marker is what turned the daemon off
    disabled_marker_reason: Option<String>,
}

/// Whether this process uses the daemon. `facts` is called only to decide, which happens
/// when no decision is kept.
#[napi]
pub fn daemon_enabled(
    workspace_root: String,
    facts: Function<(), DaemonEnablementFacts>,
) -> napi::Result<bool> {
    if let Some(enabled) = daemon_decided() {
        return Ok(enabled);
    }
    Ok(decide(workspace_root, facts.call(())?).enabled)
}

fn decide(workspace_root: String, facts: DaemonEnablementFacts) -> DaemonEnablementResult {
    // Node decodes a value that is not UTF-8 instead of dropping it
    let nx_daemon = std::env::var_os("NX_DAEMON").map(|value| value.to_string_lossy().into_owned());
    let surroundings = Surroundings {
        nx_daemon: nx_daemon.as_deref(),
        ci_or_docker: is_ci() || is_docker(),
        disabled_for_this_process: is_daemon_disabled_for_this_process(),
        has_nx_json: Path::new(&workspace_root).join("nx.json").exists(),
    };
    if ruled_out(&facts, &surroundings) {
        return remember(DaemonEnablementResult {
            enabled: false,
            disabled_marker_reason: None,
        });
    }
    let disabled_marker_reason = (surroundings.nx_daemon != Some("true"))
        .then(|| disabled_marker(&workspace_data_directory(&workspace_root, None).join("d")))
        .flatten();
    remember(DaemonEnablementResult {
        enabled: disabled_marker_reason.is_none(),
        disabled_marker_reason,
    })
}

fn remember(decision: DaemonEnablementResult) -> DaemonEnablementResult {
    *DECIDED.lock() = Some(decision.clone());
    decision
}

/// Forgets the decision, so the next ask decides again
#[napi]
pub fn forget_daemon_enablement() {
    *DECIDED.lock() = None;
}

/// Whether the daemon is on, or nothing before the first decision and after it is forgotten
pub(crate) fn daemon_decided() -> Option<bool> {
    DECIDED.lock().as_ref().map(|decision| decision.enabled)
}

/// The on-disk marker's reason, when the marker is what turned the daemon off in that decision
#[napi]
pub fn daemon_disabled_marker_reason() -> Option<String> {
    let decided = DECIDED.lock();
    decided.as_ref()?.disabled_marker_reason.clone()
}

/// Whether the daemon is on, as last decided
#[cfg_attr(target_arch = "wasm32", allow(dead_code))]
pub(crate) fn daemon_decided_enabled() -> bool {
    daemon_decided() == Some(true)
}

/// What Rust reads for itself
struct Surroundings<'a> {
    nx_daemon: Option<&'a str>,
    ci_or_docker: bool,
    disabled_for_this_process: bool,
    has_nx_json: bool,
}

/// Every rule of `enabled()` but the on-disk marker
fn ruled_out(facts: &DaemonEnablementFacts, surroundings: &Surroundings) -> bool {
    let nx_daemon = surroundings.nx_daemon;
    facts.version_mismatch
        || (surroundings.ci_or_docker && nx_daemon != Some("true"))
        || surroundings.disabled_for_this_process
        || !surroundings.has_nx_json
        // A `useDaemonProcess` that is neither a boolean nor unset matches no rule
        || matches!(
            (facts.use_daemon_process.as_ref(), nx_daemon),
            (None | Some(Value::Bool(true)), Some("false"))
                | (Some(Value::Bool(false)), None | Some("false"))
        )
}

/// `isDocker()`
fn is_docker() -> bool {
    in_docker(Path::new("/.dockerenv"), Path::new("/proc/self/cgroup"))
}

fn in_docker(dockerenv: &Path, cgroup: &Path) -> bool {
    fs::metadata(dockerenv).is_ok()
        || fs::read(cgroup).is_ok_and(|cgroup| String::from_utf8_lossy(&cgroup).contains("docker"))
}

/// `readDaemonDisabledMarker()`
fn disabled_marker(daemon_dir: &Path) -> Option<String> {
    let marker = fs::read(daemon_dir.join("disabled")).ok()?;
    Some(String::from_utf8_lossy(&marker).into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const USABLE: Surroundings = Surroundings {
        nx_daemon: None,
        ci_or_docker: false,
        disabled_for_this_process: false,
        has_nx_json: true,
    };

    fn facts(use_daemon_process: Option<Value>) -> DaemonEnablementFacts {
        DaemonEnablementFacts {
            version_mismatch: false,
            use_daemon_process,
        }
    }

    fn enabled(use_daemon_process: Option<bool>, nx_daemon: Option<&str>) -> bool {
        !ruled_out(
            &facts(use_daemon_process.map(Value::Bool)),
            &Surroundings {
                nx_daemon,
                ..USABLE
            },
        )
    }

    // The only test that writes the decision: a second one would race this over it
    #[test]
    fn rust_keeps_the_last_decision_until_it_is_forgotten() {
        let decided = |enabled, marker: Option<&str>| {
            remember(DaemonEnablementResult {
                enabled,
                disabled_marker_reason: marker.map(str::to_string),
            });
            (daemon_decided(), daemon_disabled_marker_reason())
        };

        assert_eq!(decided(true, None), (Some(true), None));
        assert!(daemon_decided_enabled());
        let off = (Some(false), Some("daemon blew up".to_string()));
        assert_eq!(decided(false, Some("daemon blew up")), off);
        assert!(!daemon_decided_enabled());
        assert_eq!(decided(true, None), (Some(true), None));
        forget_daemon_enablement();
        assert_eq!(
            (daemon_decided(), daemon_disabled_marker_reason()),
            (None, None)
        );
        assert!(!daemon_decided_enabled());
    }

    #[test]
    fn the_env_takes_precedence_over_the_option() {
        assert!(!enabled(Some(true), Some("false")));
        assert!(!enabled(Some(false), None));
        assert!(!enabled(Some(false), Some("false")));
        assert!(!enabled(None, Some("false")));

        assert!(enabled(None, None));
        assert!(enabled(Some(true), None));
        assert!(enabled(Some(true), Some("true")));
        assert!(enabled(Some(false), Some("true")));
    }

    #[test]
    fn ci_and_docker_need_the_env_to_ask_for_the_daemon() {
        let enabled = |nx_daemon| {
            !ruled_out(
                &facts(None),
                &Surroundings {
                    nx_daemon,
                    ci_or_docker: true,
                    ..USABLE
                },
            )
        };

        assert!(!enabled(None));
        assert!(!enabled(Some("false")));
        assert!(enabled(Some("true")));
    }

    #[test]
    fn the_env_cannot_override_what_makes_the_daemon_unusable() {
        let asked_for = Surroundings {
            nx_daemon: Some("true"),
            ..USABLE
        };
        let mismatch = DaemonEnablementFacts {
            version_mismatch: true,
            ..facts(None)
        };
        let disabled_here = Surroundings {
            disabled_for_this_process: true,
            ..asked_for
        };
        let no_nx_json = Surroundings {
            has_nx_json: false,
            ..asked_for
        };

        assert!(!ruled_out(&facts(None), &asked_for));
        assert!(ruled_out(&mismatch, &asked_for));
        assert!(ruled_out(&facts(None), &disabled_here));
        assert!(ruled_out(&facts(None), &no_nx_json));
    }

    #[test]
    fn a_use_daemon_process_that_is_no_boolean_matches_no_rule() {
        for other in [json!("false"), Value::Null] {
            let other = facts(Some(other));
            let turned_off = Surroundings {
                nx_daemon: Some("false"),
                ..USABLE
            };

            assert!(!ruled_out(&other, &USABLE));
            assert!(!ruled_out(&other, &turned_off));
        }
    }

    #[test]
    fn reads_the_marker_as_node_reads_a_utf8_file() {
        let daemon_dir = tempfile::tempdir().unwrap();
        assert_eq!(disabled_marker(daemon_dir.path()), None);

        let marker = daemon_dir.path().join("disabled");
        fs::write(&marker, "").unwrap();
        assert_eq!(disabled_marker(daemon_dir.path()).as_deref(), Some(""));

        fs::write(&marker, b"boom \xff").unwrap();
        assert_eq!(
            disabled_marker(daemon_dir.path()).as_deref(),
            Some("boom \u{fffd}")
        );
    }

    #[test]
    fn sees_docker_from_its_env_file_or_its_cgroup() {
        let dir = tempfile::tempdir().unwrap();
        let (dockerenv, cgroup) = (dir.path().join(".dockerenv"), dir.path().join("cgroup"));
        assert!(!in_docker(&dockerenv, &cgroup));

        fs::write(&cgroup, "0::/user.slice").unwrap();
        assert!(!in_docker(&dockerenv, &cgroup));

        fs::write(&cgroup, "12:pids:/docker/abc").unwrap();
        assert!(in_docker(&dockerenv, &cgroup));

        fs::write(&cgroup, "0::/user.slice").unwrap();
        fs::write(&dockerenv, "").unwrap();
        assert!(in_docker(&dockerenv, &cgroup));
    }
}
