//! Whether this process uses the daemon: `DaemonEnablement.enabled()` of
//! `daemon/client/enablement.ts`, for the native client

use std::fs;
use std::path::Path;

use serde_json::Value;

use crate::native::utils::ci::is_ci;

/// What only JS knows
#[napi(object, object_to_js = false)]
pub struct DaemonEnablementFacts {
    /// `isNxVersionMismatch()`
    pub version_mismatch: bool,
    /// `useDaemonProcess` of `readNxJson()`, which follows `extends`
    #[napi(ts_type = "unknown")]
    pub use_daemon_process: Option<Value>,
    /// `isDaemonDisabledForThisProcess()`
    pub disabled_for_this_process: bool,
    /// `DAEMON_DIR_FOR_CURRENT_WORKSPACE`, where JS writes the disabled marker
    pub daemon_dir: String,
}

#[napi(object)]
pub struct DaemonEnablementResult {
    pub enabled: bool,
    /// The on-disk marker's reason, when the marker is what turned the daemon off
    pub disabled_marker_reason: Option<String>,
}

#[napi]
pub fn daemon_enablement(
    workspace_root: String,
    facts: DaemonEnablementFacts,
) -> DaemonEnablementResult {
    // Node decodes a value that is not UTF-8 instead of dropping it
    let nx_daemon = std::env::var_os("NX_DAEMON").map(|value| value.to_string_lossy().into_owned());
    let nx_daemon = nx_daemon.as_deref();
    let has_nx_json = Path::new(&workspace_root).join("nx.json").exists();
    if ruled_out(&facts, nx_daemon, is_ci() || is_docker(), has_nx_json) {
        return DaemonEnablementResult {
            enabled: false,
            disabled_marker_reason: None,
        };
    }
    let disabled_marker_reason = (nx_daemon != Some("true"))
        .then(|| disabled_marker(Path::new(&facts.daemon_dir)))
        .flatten();
    DaemonEnablementResult {
        enabled: disabled_marker_reason.is_none(),
        disabled_marker_reason,
    }
}

/// Every rule of `enabled()` but the on-disk marker
fn ruled_out(
    facts: &DaemonEnablementFacts,
    nx_daemon: Option<&str>,
    ci_or_docker: bool,
    has_nx_json: bool,
) -> bool {
    facts.version_mismatch
        || (ci_or_docker && nx_daemon != Some("true"))
        || facts.disabled_for_this_process
        || !has_nx_json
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

    fn facts(use_daemon_process: Option<Value>) -> DaemonEnablementFacts {
        DaemonEnablementFacts {
            version_mismatch: false,
            use_daemon_process,
            disabled_for_this_process: false,
            daemon_dir: String::new(),
        }
    }

    fn enabled(use_daemon_process: Option<bool>, nx_daemon: Option<&str>) -> bool {
        !ruled_out(
            &facts(use_daemon_process.map(Value::Bool)),
            nx_daemon,
            false,
            true,
        )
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
        let enabled = |nx_daemon| !ruled_out(&facts(None), nx_daemon, true, true);

        assert!(!enabled(None));
        assert!(!enabled(Some("false")));
        assert!(enabled(Some("true")));
    }

    #[test]
    fn the_env_cannot_override_what_makes_the_daemon_unusable() {
        let mismatch = DaemonEnablementFacts {
            version_mismatch: true,
            ..facts(None)
        };
        let disabled_here = DaemonEnablementFacts {
            disabled_for_this_process: true,
            ..facts(None)
        };

        assert!(ruled_out(&mismatch, Some("true"), false, true));
        assert!(ruled_out(&disabled_here, Some("true"), false, true));
        assert!(ruled_out(&facts(None), Some("true"), false, false));
    }

    #[test]
    fn a_use_daemon_process_that_is_no_boolean_matches_no_rule() {
        for other in [json!("false"), Value::Null] {
            let other = facts(Some(other));

            assert!(!ruled_out(&other, None, false, true));
            assert!(!ruled_out(&other, Some("false"), false, true));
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
