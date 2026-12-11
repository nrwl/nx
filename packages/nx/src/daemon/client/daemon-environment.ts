import { lstatSync } from 'node:fs';
import { basename, delimiter } from 'node:path';
import { hashObject } from '../../hasher/file-hasher';
import { isOwnedRealDirectory } from '../../utils/owned-private-dir';
import { readPerfLoggingMode } from '../../utils/perf-logging-mode';

const DAEMON_ENV_REQUIRED_SETTINGS = {
  NX_PROJECT_GLOB_CACHE: 'false',
  NX_CACHE_PROJECTS_CONFIG: 'false',
};

/**
 * Logging defaults the daemon runs with when the client's env says nothing,
 * so `daemon.log` is useful without the user opting in. They are listed in
 * `DAEMON_ENV_VARS_EXCLUSIONS` to keep them out of the graph identity digest
 * (`--verbose` alone would otherwise discard the cached graph), so the
 * reflection loop skips them and `getDaemonEnv` applies the client's value
 * for them separately.
 */
const DAEMON_ENV_OVERRIDABLE_SETTINGS = {
  NX_VERBOSE_LOGGING: 'true',
  NX_PERF_LOGGING: 'true',
  NX_NATIVE_LOGGING: 'nx=debug',
};

/**
 * Env vars that should NOT be sent to the daemon because they cannot affect
 * the project graph. Only vars that can actually affect the project graph
 * (e.g. PATH, JAVA_HOME, GRADLE_HOME) should be allowed through. The
 * `DAEMON_ENV_OVERRIDABLE_SETTINGS` keys are the exception: they are listed
 * for the digest's sake and still reach the daemon, see `getDaemonEnv`.
 */
const DAEMON_ENV_VARS_EXCLUSIONS = new Set([
  // Nx task-scoped vars
  'NX_TASK_TARGET_CONFIGURATION',
  'NX_TASK_TARGET_PROJECT',
  'NX_TASK_TARGET_TARGET',
  'NX_TASK_HASH',
  'NX_TERMINAL_OUTPUT_PATH',
  'NX_TERMINAL_CAPTURE_STDERR',
  'NX_STREAM_OUTPUT',
  'NX_PREFIX_OUTPUT',
  'NX_FORKED_TASK_EXECUTOR',
  'NX_SET_CLI',
  'NX_INVOKED_BY_RUNNER',
  // NX_LOAD_DOT_ENV_FILES is intentionally NOT excluded: it must reach the
  // daemon so graph-time dotenv resolution honors the user's opt-out. It is
  // sent normalized rather than reflected — see normalizedLoadDotEnvFiles.
  'NX_SKIP_NX_CACHE',
  'NX_CACHE_FAILURES',
  'NX_REJECT_UNKNOWN_LOCAL_CACHE',
  'NX_IGNORE_CYCLES',
  'NX_BATCH_MODE',
  'NX_CI_EXECUTION_ID',
  'NX_DAEMON_PROCESS',
  'NX_CLI_SET',
  // Set by Nx Console on the extension host; always equals the daemon's own
  // workspace root (foreign-workspace messages are rejected), and the daemon
  // resolves its root at startup before any client env is applied. The spawn
  // env keeps it so that startup resolution honors the pinned root.
  'NX_WORKSPACE_ROOT_PATH',
  // The message-size ceiling is read when a connection is accepted, before the
  // client's env could apply, so reflecting it would hand one client's value
  // to the next client's connection. Pinned at daemon spawn instead; see
  // getDaemonSpawnEnv.
  'NX_MAX_MESSAGE_SIZE',
  // Read when the daemon resolves its cache directories at startup. Pinned at
  // spawn instead, so one client's opt-out never reaches later clients.
  'NX_ALLOW_INSECURE_DIRECTORIES',
  // Analytics dimension only. Differs between a run launched through a
  // package manager and one launched from the bin. Pinned at spawn instead.
  'NX_ANALYTICS_PACKAGE_MANAGER_VERSION',
  // Identifies the repository and cannot affect the graph. Pinned at spawn
  // instead, so the daemon and its plugin workers do not derive it again.
  'NX_WORKSPACE_REPO_KEY',
  // The daemon records the mode it started in and a client on the other mode
  // replaces it, so reflecting a client's value would only contradict that
  // record. Pinned at spawn instead.
  'NX_NATIVE_EXPERIMENT',

  // Nx UI/logging vars (don't affect graph structure)
  'NX_TUI',
  'NX_TUI_AUTO_EXIT',
  'NX_TUI_SKIP_CAPABILITY_CHECK',
  'NX_VERBOSE_LOGGING',
  'NX_PERF_LOGGING',
  'NX_NATIVE_LOGGING',
  'NX_PROFILE',
  'NX_DAEMON_VERBOSE_LOGGING',
  'NX_ORIGINAL_FORCE_COLOR',

  // AI agent detection vars (the daemon itself is not an AI agent)
  'CLAUDECODE',
  'CLAUDE_CODE',
  'REPL_ID',
  'CURSOR_TRACE_ID',
  'COMPOSER_NO_INTERACTION',
  'OPENCODE',
  'CODEX_THREAD_ID',
  'SUPERSET_AGENT_ID',
  'GEMINI_CLI',
  'COPILOT_CLI',
  'GROK_SESSION_ID',
  'AI_AGENT',

  // Set per session or per release alongside the detection vars above, so they
  // churn the daemon's environment across sessions of the same agent. Named
  // rather than prefix-matched: COPILOT_HOME and COPILOT_GITHUB_TOKEN share the
  // prefix and are kept on purpose, CLAUDE_PID is not under CLAUDE_CODE_, and
  // an AGY_ prefix could collide with unrelated user vars.
  'COPILOT_AGENT_SESSION_ID',
  'COPILOT_CLI_BINARY_VERSION',
  'CLAUDE_PID',
  'AGY_REQUIRE_AUTHENTICATED_UI_BOOTSTRAP',

  // Grok Build sets these per turn, session or process. Named rather than
  // prefix-matched: user config can read GROK_ vars, and isSandbox() reads
  // CURSOR_SANDBOX.
  'GROK_HOST_SERVER_REMOTE_SETTINGS_FILE',
  'GROK_PERMISSION_CLI_RULES',
  'CURSOR_CONVERSATION_ID',
  'CURSOR_REQUEST_ID',
  'CURSOR_PRIVATE_INFERENCE_CONFIG',
  '__CURSOR_SANDBOX_ENV_RESTORE',

  // Editors / IDEs
  'NX_CONSOLE',

  // Shell mechanics
  '_',
  'SHLVL',
  'PWD',
  'OLDPWD',
  'SHELL_SESSION_ID',
  'TERM_SESSION_ID',
  'SECURITYSESSIONID',
  'COMMAND_MODE',
  'WINDOWID',
  'COLUMNS',
  'LINES',
  'TMPDIR',
  'PROMPT',

  // Package-manager per-invocation vars not covered by the npm_/pnpm_ prefixes
  'INIT_CWD',
  'COLOR',

  // Per-shell-session state; these tools' other vars are stable or can be
  // meaningful (e.g. fnm's FNM_DIR), so no prefix exclusion
  'FNM_MULTISHELL_PATH',
  'POSH_SESSION_ID',
  'MISE_SHELL',

  // Editor preference; graph computation is non-interactive
  'EDITOR',
  'VISUAL',

  // Output presentation
  'PAGER',
  'FORCE_COLOR',
  'NO_COLOR',
  'NODE_DISABLE_COLORS',
  'FORCE_HYPERLINK',

  // Terminal identification/presentation; differs per terminal app, so it
  // churns whenever clients from different terminals share the daemon
  'TERM',
  'TERM_PROGRAM',
  'TERM_PROGRAM_VERSION',
  'COLORTERM',
  'COLORFGBG',
  'VTE_VERSION',
  'GNOME_TERMINAL_SCREEN',
  'GNOME_TERMINAL_SERVICE',
  'WT_SESSION',
  'WT_PROFILE_ID',
  'TERMINAL_EMULATOR',
  'TERMINUS_SUBLIME',
  'ConEmuTask',
  'ZELLIJ_PANE_ID',
  'LC_TERMINAL',
  'LC_TERMINAL_VERSION',

  // Injected by VS Code and its extensions into integrated terminals. Single
  // entries rather than GIT_/CHROME_/COPILOT_ prefixes: GIT_DIR, CHROME_BIN,
  // COPILOT_HOME and COPILOT_GITHUB_TOKEN are functional inputs.
  'GIT_ASKPASS',
  'GIT_EDITOR',
  'GIT_PAGER',
  'GIT_MERGE_AUTOEDIT',
  'APPLICATION_INSIGHTS_NO_STATSBEAT',
  // Override for the @microsoft/mxc-sdk sandbox binaries; the SDK falls back
  // to its bundled binaries when unset
  'MXC_BIN_DIR',
  'CHROME_CRASHPAD_PIPE_NAME',
  'COPILOT_OTEL_FILE_EXPORTER_PATH',
  'COPILOT_DEBUG_NONCE',

  // Session / auth
  'SSH_AUTH_SOCK',
  'SSH_AGENT_PID',
  'XDG_SESSION_ID',
  'DBUS_SESSION_BUS_ADDRESS',
  'DISPLAY',

  // macOS internals
  '__CF_USER_TEXT_ENCODING',
  '__CFBundleIdentifier',

  // Set by git per invocation when Nx runs from a hook. Exact entries rather
  // than a GIT_ prefix, which would also swallow GIT_DIR.
  'GIT_INDEX_FILE',
  'GIT_PREFIX',
  'GIT_REFLOG_ACTION',
  'GIT_AUTHOR_NAME',
  'GIT_AUTHOR_EMAIL',
  'GIT_AUTHOR_DATE',
  'GIT_COMMITTER_NAME',
  'GIT_COMMITTER_EMAIL',
  'GIT_COMMITTER_DATE',
]);

/**
 * Env var prefixes that should never be sent to the daemon.
 * These cover CI platforms, package managers, editors, and terminals.
 */
const DAEMON_ENV_PREFIX_EXCLUSIONS = [
  // CI platforms
  'GITHUB_',
  'RUNNER_',
  'CI_JOB_',
  'CI_PIPELINE_',
  'CIRCLE_',
  'JENKINS_',
  'BUILD_',
  'AGENT_',
  'SYSTEM_TASK',

  // Package managers (process-scoped)
  'npm_',
  'pnpm_',
  'PNPM_',
  'COREPACK_',

  // Nx Cloud runner/agent vars (per-worker values like NX_CLOUD_WORKER_ID
  // and NX_CLOUD_EXECUTION_ID diverge between distributed-execution workers
  // and cannot affect the project graph; without this every worker that
  // talks to the daemon would force a graph recompute). The cloud auth/access
  // tokens are allow-listed below — they are stable and signal cloud usage.
  'NX_CLOUD_',

  // Editors / IDEs
  'VSCODE_',
  'JETBRAINS_',
  'ELECTRON_',

  // AI agent harnesses (per-session ids and runtime vars; the bare
  // CLAUDECODE/CLAUDE_CODE detection vars are excluded above)
  'CLAUDE_CODE_',
  'ANTIGRAVITY_',

  // Shell prompts / integrations (per-command and per-session state)
  'ATUIN_',
  'STARSHIP_',
  'MCFLY_',
  'DIRENV_',
  '__MISE_',

  // Terminal emulators
  'ITERM_',
  'KITTY_',
  'WEZTERM_',
  'ALACRITTY_',
  'KONSOLE_',
  'GHOSTTY_',
  'TMUX',

  // Benchmarking / profiling tools
  'HYPERFINE_', // hyperfine sets HYPERFINE_RANDOMIZED_ENVIRONMENT_OFFSET for each iteration
];

/**
 * Env var name patterns that should never be sent to the daemon. For vars
 * whose NAME embeds a process id, so neither an exact entry nor a safe
 * prefix can match them.
 */
const DAEMON_ENV_PATTERN_EXCLUSIONS = [
  // Set by Windows 11 explorer.exe as EFC_<pid> (observed as EFC_<pid>_<hash>
  // in Electron-spawned shells); regenerated on every login
  /^EFC_\d+(_\d+)?$/,
];

/**
 * Vars that match an excluded prefix but should still reach the daemon. The
 * Nx Cloud auth/access tokens are excluded by the `NX_CLOUD_` prefix, but
 * unlike the per-worker cloud vars they are stable across clients (so they
 * don't churn the daemon env) and signal that the workspace uses Nx Cloud
 * (e.g. for analytics). Keep them.
 */
const DAEMON_ENV_PREFIX_EXCLUSION_OVERRIDES = new Set([
  'NX_CLOUD_ACCESS_TOKEN',
  'NX_CLOUD_AUTH_TOKEN',
]);

function isExcludedEnvVar(key: string): boolean {
  if (
    DAEMON_ENV_VARS_EXCLUSIONS.has(key) ||
    DAEMON_ENV_PATTERN_EXCLUSIONS.some((pattern) => pattern.test(key))
  ) {
    return true;
  }
  if (DAEMON_ENV_PREFIX_EXCLUSION_OVERRIDES.has(key)) {
    return false;
  }
  return DAEMON_ENV_PREFIX_EXCLUSIONS.some((prefix) => key.startsWith(prefix));
}

/**
 * Digest of the client-controlled portion of the daemon env: the vars
 * `getDaemonEnv` would send, minus the required settings the daemon pins
 * itself. Skipping those yields the same digest whether the process is a
 * daemon plugin worker (which has them set) or a daemonless one (which
 * typically does not).
 */
export function hashDaemonClientEnv(): string {
  const env: NodeJS.ProcessEnv = {};
  for (const key in process.env) {
    if (
      !isExcludedEnvVar(key) &&
      !Object.hasOwn(DAEMON_ENV_REQUIRED_SETTINGS, key)
    ) {
      env[key] = process.env[key];
    }
  }
  env.NX_LOAD_DOT_ENV_FILES = normalizedLoadDotEnvFiles();
  return hashObject(env);
}

/**
 * `NX_LOAD_DOT_ENV_FILES` as its meaning rather than its spelling. `run-command`
 * stamps `'true'` once the graph exists, so a task child sends it where its
 * parent sent nothing; every reader outside the task runner treats both alike
 * (`!== 'false'`). Reflecting the spelling would flip the daemon env on each
 * alternation and discard the graph cache both ways.
 */
function normalizedLoadDotEnvFiles(): 'true' | 'false' {
  return process.env.NX_LOAD_DOT_ENV_FILES === 'false' ? 'false' : 'true';
}

export function getDaemonEnv() {
  const env: NodeJS.ProcessEnv = { ...DAEMON_ENV_OVERRIDABLE_SETTINGS };
  for (const key in process.env) {
    if (!isExcludedEnvVar(key)) {
      env[key] = process.env[key];
    }
  }
  // Excluded from the loop above for the graph identity digest, so the
  // client's value for them is applied here instead of being dropped.
  for (const key of Object.keys(DAEMON_ENV_OVERRIDABLE_SETTINGS)) {
    if (process.env[key] !== undefined) {
      env[key] = process.env[key];
    }
  }
  env.NX_LOAD_DOT_ENV_FILES = normalizedLoadDotEnvFiles();
  return Object.assign(env, DAEMON_ENV_REQUIRED_SETTINGS);
}

let clientEnvGeneration = 0;
let clientEnvApplySequence = 0;
let appliedClientEnv: NodeJS.ProcessEnv | undefined;

/**
 * Count of client env applications that changed at least one variable, in
 * `process.env` or against the previously applied client env. Digest equality
 * alone cannot guard a cache write: an env that changed and changed back
 * mid-pass yields the pass-start digest again, while the count still moves.
 */
export function getDaemonClientEnvGeneration(): number {
  return clientEnvGeneration;
}

/**
 * Env for spawning the daemon process. On top of the reflected env, it must
 * keep excluded vars the daemon needs to start correctly:
 * - ELECTRON_RUN_AS_NODE (matched by the ELECTRON_ prefix exclusion): when
 *   the spawning client runs inside an Electron host, process.execPath is
 *   the Electron binary and only this var makes it run the daemon's Node
 *   entry point.
 * - NX_WORKSPACE_ROOT_PATH: the daemon resolves its workspace root at
 *   startup by walking up from cwd looking for workspace markers; without
 *   the pin, a root without markers under an ancestor that has them
 *   resolves to the ancestor and the daemon publishes its socket under the
 *   wrong workspace.
 * - NX_MAX_MESSAGE_SIZE and NX_ALLOW_INSECURE_DIRECTORIES: excluded from
 *   reflection (see above), so the value here holds for the daemon's whole
 *   lifetime. Changing either therefore needs a daemon restart (`nx reset`).
 * - NX_ANALYTICS_PACKAGE_MANAGER_VERSION: without it, the daemon resolves
 *   the version itself at startup, which can spawn the package manager.
 * - TMPDIR: without it, os.tmpdir() in the daemon and every process it
 *   starts falls back to the shared /tmp instead of the user's own.
 * - NX_PERF_LOGGING, when it names a report directory: the daemon defaults to
 *   `true`, which logs and writes no report.
 */
export function getDaemonSpawnEnv() {
  const env = withoutBerryBinFoldersOnPath(getDaemonEnv());
  if (process.env.ELECTRON_RUN_AS_NODE !== undefined) {
    env.ELECTRON_RUN_AS_NODE = process.env.ELECTRON_RUN_AS_NODE;
  }
  if (process.env.NX_WORKSPACE_ROOT_PATH !== undefined) {
    env.NX_WORKSPACE_ROOT_PATH = process.env.NX_WORKSPACE_ROOT_PATH;
  }
  if (process.env.NX_MAX_MESSAGE_SIZE !== undefined) {
    env.NX_MAX_MESSAGE_SIZE = process.env.NX_MAX_MESSAGE_SIZE;
  }
  if (process.env.TMPDIR !== undefined) {
    env.TMPDIR = process.env.TMPDIR;
  }
  if (process.env.NX_ALLOW_INSECURE_DIRECTORIES !== undefined) {
    env.NX_ALLOW_INSECURE_DIRECTORIES =
      process.env.NX_ALLOW_INSECURE_DIRECTORIES;
  }
  if (process.env.NX_ANALYTICS_PACKAGE_MANAGER_VERSION !== undefined) {
    env.NX_ANALYTICS_PACKAGE_MANAGER_VERSION =
      process.env.NX_ANALYTICS_PACKAGE_MANAGER_VERSION;
  }
  if (process.env.NX_WORKSPACE_REPO_KEY !== undefined) {
    env.NX_WORKSPACE_REPO_KEY = process.env.NX_WORKSPACE_REPO_KEY;
  }
  if (process.env.NX_NATIVE_EXPERIMENT !== undefined) {
    env.NX_NATIVE_EXPERIMENT = process.env.NX_NATIVE_EXPERIMENT;
  }
  const { reportDir } = readPerfLoggingMode();
  if (reportDir) {
    env.NX_PERF_LOGGING = reportDir;
  }
  return env;
}

/**
 * A copy of the env the last `applyDaemonEnvFromClient` call applied, with a
 * sequence that advances on every call, or `undefined` before the first. For a
 * caller that let code it ran (a user config, say) write over `process.env`
 * and has to put the client's env back: the generation cannot tell it an apply
 * happened, since an apply whose values the config had already written changes
 * nothing.
 */
export function getAppliedDaemonClientEnv():
  | { sequence: number; env: NodeJS.ProcessEnv }
  | undefined {
  return appliedClientEnv
    ? { sequence: clientEnvApplySequence, env: { ...appliedClientEnv } }
    : undefined;
}

/**
 * Without the deletion step, a var set by one client (e.g.
 * `NX_PREFER_NODE_STRIP_TYPES=true` or `JAVA_TOOL_OPTIONS=...` for a single
 * command) would persist in the daemon and leak into every subsequent
 * client's project-graph computation. Deletion skips excluded vars and
 * required settings, which the daemon owns and clients should not control.
 *
 * The returned keys are those `process.env` moved on plus those the client's
 * env moved on since the last applied one: a value a config wrote mid-load can
 * already match what the next client sends, and the graph computed under the
 * previous client is stale all the same.
 */
export function applyDaemonEnvFromClient(newEnv: NodeJS.ProcessEnv): string[] {
  const changedKeys = new Set<string>();
  const allKeys = new Set([
    ...Object.keys(process.env),
    ...Object.keys(newEnv),
  ]);
  for (const key of allKeys) {
    if (key in newEnv) {
      if (process.env[key] !== newEnv[key]) {
        process.env[key] = newEnv[key];
        changedKeys.add(key);
      }
    } else if (
      !isExcludedEnvVar(key) &&
      !Object.hasOwn(DAEMON_ENV_REQUIRED_SETTINGS, key)
    ) {
      delete process.env[key];
      changedKeys.add(key);
    }
  }
  if (appliedClientEnv) {
    for (const key of new Set([
      ...Object.keys(appliedClientEnv),
      ...Object.keys(newEnv),
    ])) {
      if (appliedClientEnv[key] !== newEnv[key]) {
        changedKeys.add(key);
      }
    }
  }
  if (changedKeys.size > 0) {
    clientEnvGeneration++;
  }
  clientEnvApplySequence++;
  appliedClientEnv = { ...newEnv };
  return [...changedKeys];
}

const BERRY_BIN_FOLDER_GRAPH_IDENTITY = '<YARN_BERRY_BIN_FOLDER>';

// The `node_modules/.bin` folders npm and pnpm prepend to PATH, and the
// `node-gyp-bin` folder that follows them.
const PACKAGE_MANAGER_PATH_ENTRY =
  /(^|\/)(node_modules\/\.bin|node-gyp-bin)\/?$/;
// pnpm's bin shims export a NODE_PATH that points into its virtual store.
const PNPM_SHIM_NODE_PATH_ENTRY = /(^|\/)node_modules\/\.pnpm\//;

/**
 * Drops what the launcher added to the env (npm and pnpm bin folders on PATH,
 * NODE, pnpm's shim NODE_PATH, Yarn Berry's per-invocation bin folder), so
 * clients that differ only by it compare equal. BERRY_BIN_FOLDER is pinned to
 * a sentinel instead, which keeps a Yarn launch distinct from a direct one.
 * Returns a copy; never mutates runtime env.
 */
export function normalizeDaemonEnvironmentForGraph(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform
): NodeJS.ProcessEnv {
  const normalized = { ...env };
  const pathDelimiter = platform === 'win32' ? ';' : ':';
  const canonicalize = (value: string) =>
    platform === 'win32' ? value.replaceAll('\\', '/').toLowerCase() : value;
  const withoutEntries = (
    key: string | undefined,
    isLauncherEntry: (canonicalEntry: string) => boolean
  ) => {
    if (!key || !normalized[key]) {
      return;
    }
    const kept = normalized[key]
      .split(pathDelimiter)
      .filter((entry) => !isLauncherEntry(canonicalize(entry)));
    if (kept.length > 0) {
      normalized[key] = kept.join(pathDelimiter);
    } else {
      delete normalized[key];
    }
  };

  const berryBinFolder = normalized.BERRY_BIN_FOLDER;
  const canonicalBerryBinFolder = berryBinFolder
    ? canonicalize(berryBinFolder)
    : undefined;
  withoutEntries(
    Object.keys(normalized).find((key) => key.toUpperCase() === 'PATH'),
    (entry) =>
      entry === canonicalBerryBinFolder ||
      PACKAGE_MANAGER_PATH_ENTRY.test(entry)
  );
  withoutEntries('NODE_PATH', (entry) => PNPM_SHIM_NODE_PATH_ENTRY.test(entry));
  delete normalized.NODE;

  if (berryBinFolder) {
    normalized.BERRY_BIN_FOLDER = BERRY_BIN_FOLDER_GRAPH_IDENTITY;
  }
  return normalized;
}

export function getChangedEnvKeys(
  before: NodeJS.ProcessEnv,
  after: NodeJS.ProcessEnv
): string[] {
  const changedKeys: string[] = [];
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (before[key] !== after[key]) {
      changedKeys.push(key);
    }
  }
  return changedKeys;
}

const BERRY_BIN_FOLDER_NAME = /^xfs-[0-9a-f]{8}$/i;

function isBerryBinFolder(entry: string): boolean {
  return BERRY_BIN_FOLDER_NAME.test(basename(entry));
}

function isTrustedBerryBinFolder(dir: string): boolean {
  if (!isOwnedRealDirectory(dir)) {
    return false;
  }
  if (process.platform === 'win32') {
    return true;
  }
  try {
    return (lstatSync(dir).mode & 0o022) === 0;
  } catch {
    return false;
  }
}

function filterBerryBinFoldersOnPath(
  env: NodeJS.ProcessEnv,
  keep: (dir: string) => boolean
): NodeJS.ProcessEnv {
  const filtered = { ...env };
  for (const key of Object.keys(filtered)) {
    if (key.toUpperCase() === 'PATH' && filtered[key]) {
      filtered[key] = filtered[key]
        .split(delimiter)
        .filter((entry) => !isBerryBinFolder(entry) || keep(entry))
        .join(delimiter);
    }
  }
  return filtered;
}

export function hasBerryBinFolders(env: NodeJS.ProcessEnv): boolean {
  return env.BERRY_BIN_FOLDER !== undefined || hasBerryBinFoldersOnPath(env);
}

function hasBerryBinFoldersOnPath(env: NodeJS.ProcessEnv): boolean {
  return Object.keys(env).some(
    (key) =>
      key.toUpperCase() === 'PATH' &&
      !!env[key]?.split(delimiter).some(isBerryBinFolder)
  );
}

/**
 * Yarn Berry deletes its per-invocation bin folders when the command exits, so
 * a process that can outlive the command must not resolve binaries through
 * them. BERRY_BIN_FOLDER is kept: Yarn only ever writes it, and graph identity
 * is computed from it.
 */
export function withoutBerryBinFoldersOnPath(
  env: NodeJS.ProcessEnv
): NodeJS.ProcessEnv {
  return filterBerryBinFoldersOnPath(env, () => false);
}

export function withoutBerryBinFolders(
  env: NodeJS.ProcessEnv
): NodeJS.ProcessEnv {
  const stripped = withoutBerryBinFoldersOnPath(env);
  delete stripped.BERRY_BIN_FOLDER;
  return stripped;
}

/**
 * For work a live client is waiting on: its Yarn command, and so its bin
 * folders, are still alive, but only folders that are ours and closed to other
 * users are kept.
 */
export function withTrustedBerryBinFolders(
  env: NodeJS.ProcessEnv
): NodeJS.ProcessEnv {
  return withBerryBinFoldersKept(env, isTrustedBerryBinFolder);
}

/**
 * Like withTrustedBerryBinFolders, but also drops every bin folder outside
 * `liveFolders`.
 */
export function withLiveBerryBinFolders(
  env: NodeJS.ProcessEnv,
  liveFolders: ReadonlySet<string>
): NodeJS.ProcessEnv {
  return withBerryBinFoldersKept(
    env,
    (dir) => liveFolders.has(dir) && isTrustedBerryBinFolder(dir)
  );
}

function withBerryBinFoldersKept(
  env: NodeJS.ProcessEnv,
  keep: (dir: string) => boolean
): NodeJS.ProcessEnv {
  const kept = filterBerryBinFoldersOnPath(env, keep);
  if (kept.BERRY_BIN_FOLDER && !keep(kept.BERRY_BIN_FOLDER)) {
    delete kept.BERRY_BIN_FOLDER;
  }
  return kept;
}

let liveClientBerryEnv: NodeJS.ProcessEnv = {};

/**
 * The PATH and BERRY_BIN_FOLDER of the env the daemon applied last, keeping
 * only the bin folders a connected client still carries. The daemon's own PATH
 * lacks the client's bin folders, so workers spawned for that client's request,
 * and a daemon that starts running plugins itself, take them here.
 */
export function setLiveClientBerryEnv(env: NodeJS.ProcessEnv | undefined) {
  liveClientBerryEnv = {};
  if (!env || !hasBerryBinFolders(env)) {
    return;
  }
  for (const key of Object.keys(env)) {
    if (key === 'BERRY_BIN_FOLDER' || key.toUpperCase() === 'PATH') {
      liveClientBerryEnv[key] = env[key];
    }
  }
}

export function getLiveClientBerryEnv(): NodeJS.ProcessEnv {
  return { ...liveClientBerryEnv };
}

/**
 * Replaces the bin folders on this process's PATH with those on `env`'s PATH,
 * for a daemon that runs plugins itself rather than in workers.
 */
export function adoptBerryBinFoldersOnPath(env: NodeJS.ProcessEnv): void {
  const source = hasBerryBinFoldersOnPath(env)
    ? env
    : withoutBerryBinFoldersOnPath(process.env);
  for (const key of Object.keys(source)) {
    if (key.toUpperCase() === 'PATH') {
      process.env[key] = source[key];
    }
  }
}
