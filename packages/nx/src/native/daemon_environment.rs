//! What of a client's environment reaches the daemon: the env reflected on a
//! client's first message, and the env a started daemon gets. Both daemon
//! clients build them here.

use std::collections::HashMap;
use std::path::Path;

/// Settings the daemon always runs with.
const REQUIRED_SETTINGS: &[(&str, &str)] = &[
    ("NX_PROJECT_GLOB_CACHE", "false"),
    ("NX_CACHE_PROJECTS_CONFIG", "false"),
];

/// Settings the daemon runs with unless the client sets them.
const OVERRIDABLE_SETTINGS: &[(&str, &str)] = &[
    ("NX_VERBOSE_LOGGING", "true"),
    ("NX_PERF_LOGGING", "true"),
    ("NX_NATIVE_LOGGING", "nx=debug"),
];

/// Env vars that should NOT be sent to the daemon because they cannot affect
/// the project graph. Only vars that can actually affect the project graph
/// (e.g. PATH, JAVA_HOME, GRADLE_HOME) should be allowed through.
const EXCLUSIONS: &[&str] = &[
    // Nx task-scoped vars
    "NX_TASK_TARGET_CONFIGURATION",
    "NX_TASK_TARGET_PROJECT",
    "NX_TASK_TARGET_TARGET",
    "NX_TASK_HASH",
    "NX_WORKSPACE_ROOT",
    "NX_INVOCATION_ANCESTOR_PIDS",
    "NX_TERMINAL_OUTPUT_PATH",
    "NX_TERMINAL_CAPTURE_STDERR",
    "NX_STREAM_OUTPUT",
    "NX_PREFIX_OUTPUT",
    "NX_FORKED_TASK_EXECUTOR",
    "NX_SET_CLI",
    "NX_INVOKED_BY_RUNNER",
    // NX_LOAD_DOT_ENV_FILES is intentionally NOT excluded: it must reach the
    // daemon so graph-time dotenv resolution honors the user's opt-out. It is
    // sent normalized rather than reflected — see normalizedLoadDotEnvFiles.
    "NX_SKIP_NX_CACHE",
    "NX_CACHE_FAILURES",
    "NX_REJECT_UNKNOWN_LOCAL_CACHE",
    "NX_IGNORE_CYCLES",
    "NX_BATCH_MODE",
    "NX_CI_EXECUTION_ID",
    "NX_DAEMON_PROCESS",
    "NX_CLI_SET",
    // Set by Nx Console on the extension host; always equals the daemon's own
    // workspace root (foreign-workspace messages are rejected), and the daemon
    // resolves its root at startup before any client env is applied. The spawn
    // env keeps it so that startup resolution honors the pinned root.
    "NX_WORKSPACE_ROOT_PATH",
    // The message-size ceiling is read when a connection is accepted, before the
    // client's env could apply, so reflecting it would hand one client's value
    // to the next client's connection. Pinned at daemon spawn instead; see
    // getDaemonSpawnEnv.
    "NX_MAX_MESSAGE_SIZE",
    // Read when the daemon resolves its cache directories at startup. Pinned at
    // spawn instead, so one client's opt-out never reaches later clients.
    "NX_ALLOW_INSECURE_DIRECTORIES",
    // Analytics dimension only. Differs between a run launched through a
    // package manager and one launched from the bin. Pinned at spawn instead.
    "NX_ANALYTICS_PACKAGE_MANAGER_VERSION",
    // Identifies the repository and cannot affect the graph. Pinned at spawn
    // instead, so the daemon and its plugin workers do not derive it again.
    "NX_WORKSPACE_REPO_KEY",
    // The daemon records the mode it started in and a client on the other mode
    // replaces it, so reflecting a client's value would only contradict that
    // record. Pinned at spawn instead.
    "NX_NATIVE_EXPERIMENT",
    // Nx UI/logging vars (don't affect graph structure)
    "NX_TUI",
    "NX_TUI_AUTO_EXIT",
    "NX_TUI_SKIP_CAPABILITY_CHECK",
    "NX_VERBOSE_LOGGING",
    "NX_PERF_LOGGING",
    "NX_NATIVE_LOGGING",
    "NX_PROFILE",
    "NX_DAEMON_VERBOSE_LOGGING",
    "NX_ORIGINAL_FORCE_COLOR",
    // AI agent detection vars (the daemon itself is not an AI agent)
    "CLAUDECODE",
    "CLAUDE_CODE",
    "REPL_ID",
    "CURSOR_TRACE_ID",
    "COMPOSER_NO_INTERACTION",
    "OPENCODE",
    "CODEX_THREAD_ID",
    "SUPERSET_AGENT_ID",
    "GEMINI_CLI",
    "COPILOT_CLI",
    "GROK_SESSION_ID",
    "AI_AGENT",
    // Set per session or per release alongside the detection vars above, so they
    // churn the daemon's environment across sessions of the same agent. Named
    // rather than prefix-matched: COPILOT_HOME and COPILOT_GITHUB_TOKEN share the
    // prefix and are kept on purpose, CLAUDE_PID is not under CLAUDE_CODE_, and
    // an AGY_ prefix could collide with unrelated user vars.
    "COPILOT_AGENT_SESSION_ID",
    "COPILOT_CLI_BINARY_VERSION",
    "CLAUDE_PID",
    "AGY_REQUIRE_AUTHENTICATED_UI_BOOTSTRAP",
    // Grok Build sets these per turn, session or process. Named rather than
    // prefix-matched: user config can read GROK_ vars, and isSandbox() reads
    // CURSOR_SANDBOX.
    "GROK_HOST_SERVER_REMOTE_SETTINGS_FILE",
    "GROK_PERMISSION_CLI_RULES",
    "CURSOR_CONVERSATION_ID",
    "CURSOR_REQUEST_ID",
    "CURSOR_PRIVATE_INFERENCE_CONFIG",
    "__CURSOR_SANDBOX_ENV_RESTORE",
    // Editors / IDEs
    "NX_CONSOLE",
    // Shell mechanics
    "_",
    "SHLVL",
    "PWD",
    "OLDPWD",
    "SHELL_SESSION_ID",
    "TERM_SESSION_ID",
    "SECURITYSESSIONID",
    "COMMAND_MODE",
    "WINDOWID",
    "COLUMNS",
    "LINES",
    "TMPDIR",
    "PROMPT",
    // Package-manager per-invocation vars not covered by the npm_/pnpm_ prefixes
    "INIT_CWD",
    "COLOR",
    // Per-shell-session state; these tools' other vars are stable or can be
    // meaningful (e.g. fnm's FNM_DIR), so no prefix exclusion
    "FNM_MULTISHELL_PATH",
    "POSH_SESSION_ID",
    "MISE_SHELL",
    // Editor preference; graph computation is non-interactive
    "EDITOR",
    "VISUAL",
    // Output presentation
    "PAGER",
    "FORCE_COLOR",
    "NO_COLOR",
    "NODE_DISABLE_COLORS",
    "FORCE_HYPERLINK",
    // Terminal identification/presentation; differs per terminal app, so it
    // churns whenever clients from different terminals share the daemon
    "TERM",
    "TERM_PROGRAM",
    "TERM_PROGRAM_VERSION",
    "COLORTERM",
    "COLORFGBG",
    "VTE_VERSION",
    "GNOME_TERMINAL_SCREEN",
    "GNOME_TERMINAL_SERVICE",
    "WT_SESSION",
    "WT_PROFILE_ID",
    "TERMINAL_EMULATOR",
    "TERMINUS_SUBLIME",
    "ConEmuTask",
    "ZELLIJ_PANE_ID",
    "LC_TERMINAL",
    "LC_TERMINAL_VERSION",
    // Injected by VS Code and its extensions into integrated terminals. Single
    // entries rather than GIT_/CHROME_/COPILOT_ prefixes: GIT_DIR, CHROME_BIN,
    // COPILOT_HOME and COPILOT_GITHUB_TOKEN are functional inputs.
    "GIT_ASKPASS",
    "GIT_EDITOR",
    "GIT_PAGER",
    "GIT_MERGE_AUTOEDIT",
    "APPLICATION_INSIGHTS_NO_STATSBEAT",
    // Override for the @microsoft/mxc-sdk sandbox binaries; the SDK falls back
    // to its bundled binaries when unset
    "MXC_BIN_DIR",
    "CHROME_CRASHPAD_PIPE_NAME",
    "COPILOT_OTEL_FILE_EXPORTER_PATH",
    "COPILOT_DEBUG_NONCE",
    // Session / auth
    "SSH_AUTH_SOCK",
    "SSH_AGENT_PID",
    "XDG_SESSION_ID",
    "DBUS_SESSION_BUS_ADDRESS",
    "DISPLAY",
    // macOS internals
    "__CF_USER_TEXT_ENCODING",
    "__CFBundleIdentifier",
    // Set by git per invocation when Nx runs from a hook. Exact entries rather
    // than a GIT_ prefix, which would also swallow GIT_DIR.
    "GIT_INDEX_FILE",
    "GIT_PREFIX",
    "GIT_REFLOG_ACTION",
    "GIT_AUTHOR_NAME",
    "GIT_AUTHOR_EMAIL",
    "GIT_AUTHOR_DATE",
    "GIT_COMMITTER_NAME",
    "GIT_COMMITTER_EMAIL",
    "GIT_COMMITTER_DATE",
];

/// Env var prefixes that should never be sent to the daemon.
/// These cover CI platforms, package managers, editors, and terminals.
const PREFIX_EXCLUSIONS: &[&str] = &[
    // CI platforms
    "GITHUB_",
    "RUNNER_",
    "CI_JOB_",
    "CI_PIPELINE_",
    "CIRCLE_",
    "JENKINS_",
    "BUILD_",
    "AGENT_",
    "SYSTEM_TASK",
    // Package managers (process-scoped)
    "npm_",
    "pnpm_",
    "PNPM_",
    "COREPACK_",
    // Nx Cloud runner/agent vars (per-worker values like NX_CLOUD_WORKER_ID
    // and NX_CLOUD_EXECUTION_ID diverge between distributed-execution workers
    // and cannot affect the project graph; without this every worker that
    // talks to the daemon would force a graph recompute). The cloud auth/access
    // tokens are allow-listed below — they are stable and signal cloud usage.
    "NX_CLOUD_",
    // Editors / IDEs
    "VSCODE_",
    "JETBRAINS_",
    "ELECTRON_",
    // AI agent harnesses (per-session ids and runtime vars; the bare
    // CLAUDECODE/CLAUDE_CODE detection vars are excluded above)
    "CLAUDE_CODE_",
    "ANTIGRAVITY_",
    // Shell prompts / integrations (per-command and per-session state)
    "ATUIN_",
    "STARSHIP_",
    "MCFLY_",
    "DIRENV_",
    "__MISE_",
    // Terminal emulators
    "ITERM_",
    "KITTY_",
    "WEZTERM_",
    "ALACRITTY_",
    "KONSOLE_",
    "GHOSTTY_",
    "TMUX",
    // Benchmarking / profiling tools
    "HYPERFINE_", // hyperfine sets HYPERFINE_RANDOMIZED_ENVIRONMENT_OFFSET for each iteration
];

/// Vars that match an excluded prefix but should still reach the daemon. The
/// Nx Cloud auth/access tokens are excluded by the `NX_CLOUD_` prefix, but
/// unlike the per-worker cloud vars they are stable across clients (so they
/// don't churn the daemon env) and signal that the workspace uses Nx Cloud
/// (e.g. for analytics). Keep them.
const PREFIX_EXCLUSION_OVERRIDES: &[&str] = &["NX_CLOUD_ACCESS_TOKEN", "NX_CLOUD_AUTH_TOKEN"];

/// Excluded from reflection, but a started daemon needs them:
/// - ELECTRON_RUN_AS_NODE: when the client runs inside an Electron host, the
///   daemon's program is the Electron binary and only this var makes it run
///   the daemon's Node entry point.
/// - NX_WORKSPACE_ROOT_PATH: the daemon resolves its workspace root at startup
///   by walking up from cwd looking for workspace markers; without the pin, a
///   root without markers under an ancestor that has them resolves to the
///   ancestor and the daemon publishes its socket under the wrong workspace.
/// - NX_MAX_MESSAGE_SIZE and NX_ALLOW_INSECURE_DIRECTORIES: the value here
///   holds for the daemon's whole lifetime, so changing either needs a daemon
///   restart (`nx reset`).
/// - NX_ANALYTICS_PACKAGE_MANAGER_VERSION: without it, the daemon resolves the
///   version itself at startup, which can spawn the package manager.
/// - TMPDIR: without it, the daemon and every process it starts fall back to
///   the shared /tmp instead of the user's own.
const SPAWN_KEPT: &[&str] = &[
    "ELECTRON_RUN_AS_NODE",
    "NX_WORKSPACE_ROOT_PATH",
    "NX_MAX_MESSAGE_SIZE",
    "TMPDIR",
    "NX_ALLOW_INSECURE_DIRECTORIES",
    "NX_ANALYTICS_PACKAGE_MANAGER_VERSION",
    "NX_WORKSPACE_REPO_KEY",
    "NX_NATIVE_EXPERIMENT",
];

/// Set by Windows 11 explorer.exe as `EFC_<pid>` (observed as
/// `EFC_<pid>_<hash>` in Electron-spawned shells); regenerated on every login.
fn is_pid_named(key: &str) -> bool {
    let Some(rest) = key.strip_prefix("EFC_") else {
        return false;
    };
    let parts: Vec<&str> = rest.split('_').collect();
    parts.len() <= 2
        && parts
            .iter()
            .all(|part| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit()))
}

fn is_excluded(key: &str) -> bool {
    if EXCLUSIONS.contains(&key) || is_pid_named(key) {
        return true;
    }
    if PREFIX_EXCLUSION_OVERRIDES.contains(&key) {
        return false;
    }
    PREFIX_EXCLUSIONS
        .iter()
        .any(|prefix| key.starts_with(prefix))
}

/// Whether a client's value for `key` is reflected into the daemon. Required
/// settings are not: the daemon pins them itself.
#[napi]
pub fn is_reflected_daemon_env_var(key: String) -> bool {
    !is_excluded(&key) && !REQUIRED_SETTINGS.iter().any(|(name, _)| *name == key)
}

/// The env reflected into the daemon on a client's first message.
pub fn daemon_env(env: &HashMap<String, String>) -> HashMap<String, String> {
    let mut out: HashMap<String, String> = OVERRIDABLE_SETTINGS
        .iter()
        .map(|(key, value)| (key.to_string(), value.to_string()))
        .collect();
    for (key, value) in env {
        if !is_excluded(key) {
            out.insert(key.clone(), value.clone());
        }
    }
    // Sent as its meaning: `run-command` stamps `true` once the graph exists,
    // and every reader treats unset the same way, so reflecting the spelling
    // would flip the daemon env and discard the graph cache.
    let load_dot_env_files =
        if env.get("NX_LOAD_DOT_ENV_FILES").map(String::as_str) == Some("false") {
            "false"
        } else {
            "true"
        };
    out.insert("NX_LOAD_DOT_ENV_FILES".into(), load_dot_env_files.into());
    for (key, value) in REQUIRED_SETTINGS {
        out.insert(key.to_string(), value.to_string());
    }
    out
}

/// The env a started daemon gets.
pub fn daemon_spawn_env(env: &HashMap<String, String>) -> HashMap<String, String> {
    let mut out = without_berry_bin_folders_on_path(daemon_env(env));
    for key in SPAWN_KEPT {
        if let Some(value) = env.get(*key) {
            out.insert(key.to_string(), value.clone());
        }
    }
    // The daemon defaults to `true`, which logs and writes no report.
    if let Some(dir) = env
        .get("NX_PERF_LOGGING")
        .filter(|value| !["", "false", "0", "true", "1"].contains(&value.as_str()))
    {
        out.insert("NX_PERF_LOGGING".into(), dir.clone());
    }
    out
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

pub fn defined(env: HashMap<String, Option<String>>) -> HashMap<String, String> {
    env.into_iter()
        .filter_map(|(key, value)| value.map(|value| (key, value)))
        .collect()
}

/// Yarn Berry deletes its per-invocation bin folders (`xfs-<8 hex>`) when the
/// command exits, so a daemon that outlives the command must not resolve
/// binaries through them. BERRY_BIN_FOLDER is kept: Yarn only ever writes it,
/// and graph identity is computed from it.
fn without_berry_bin_folders_on_path(mut env: HashMap<String, String>) -> HashMap<String, String> {
    let delimiter = if cfg!(windows) { ';' } else { ':' };
    for (key, value) in env.iter_mut() {
        if !key.eq_ignore_ascii_case("PATH") || value.is_empty() {
            continue;
        }
        *value = value
            .split(delimiter)
            .filter(|entry| !is_berry_bin_folder(entry))
            .collect::<Vec<_>>()
            .join(&delimiter.to_string());
    }
    env
}

fn is_berry_bin_folder(entry: &str) -> bool {
    Path::new(entry)
        .file_name()
        .and_then(|name| name.to_str())
        .and_then(|name| {
            name.get(..4)
                .filter(|p| p.eq_ignore_ascii_case("xfs-"))
                .map(|_| &name[4..])
        })
        .is_some_and(|hex| hex.len() == 8 && hex.bytes().all(|b| b.is_ascii_hexdigit()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env(entries: &[(&str, &str)]) -> HashMap<String, String> {
        entries
            .iter()
            .map(|(key, value)| (key.to_string(), value.to_string()))
            .collect()
    }

    #[test]
    fn a_started_daemon_resolves_nothing_through_yarn_berry_bin_folders() {
        let sep = if cfg!(windows) { ";" } else { ":" };
        let path = ["/tmp/xfs-0a1b2c3d", "/usr/bin", "/tmp/xfs-notafold"].join(sep);
        let spawned = daemon_spawn_env(&env(&[
            ("PATH", &path),
            ("BERRY_BIN_FOLDER", "/tmp/xfs-0a1b2c3d"),
        ]));

        assert_eq!(spawned["PATH"], ["/usr/bin", "/tmp/xfs-notafold"].join(sep));
        assert_eq!(spawned["BERRY_BIN_FOLDER"], "/tmp/xfs-0a1b2c3d");
        // The reflected env keeps them: the client's command is still alive.
        assert_eq!(daemon_env(&env(&[("PATH", &path)]))["PATH"], path);
    }

    #[test]
    fn an_nx_command_inside_a_task_reflects_the_env_of_the_one_that_started_it() {
        let outer = env(&[("JAVA_HOME", "/opt/java")]);
        let inner = env(&[
            ("JAVA_HOME", "/opt/java"),
            ("NX_WORKSPACE_ROOT", "/ws"),
            ("NX_INVOCATION_ANCESTOR_PIDS", "1,2"),
        ]);

        assert_eq!(daemon_env(&inner), daemon_env(&outer));
        assert_eq!(daemon_spawn_env(&inner), daemon_spawn_env(&outer));
        // A var the graph can depend on still tells two clients apart.
        assert_ne!(
            daemon_env(&env(&[("JAVA_HOME", "/opt/other")])),
            daemon_env(&outer)
        );
    }

    #[test]
    fn excludes_only_pid_shaped_efc_vars() {
        assert!(is_pid_named("EFC_1234"));
        assert!(is_pid_named("EFC_1234_5678"));
        assert!(!is_pid_named("EFC_SETTING"));
        assert!(!is_pid_named("EFC_1_2_3"));
        assert!(!is_pid_named("EFC_"));
    }
}
