import { lstatSync } from 'node:fs';
import { basename, delimiter } from 'node:path';
import { hashObject } from '../../hasher/file-hasher';
import { isOwnedRealDirectory } from '../../utils/owned-private-dir';
import {
  advanceClientEnvGeneration,
  daemonEnv,
  daemonSpawnEnv,
  isReflectedDaemonEnvVar,
} from '../../native';

/**
 * Digest of the client-controlled portion of the daemon env: the vars
 * `getDaemonEnv` would send, minus the required settings the daemon pins
 * itself. Skipping those yields the same digest whether the process is a
 * daemon plugin worker (which has them set) or a daemonless one (which
 * typically does not).
 */
export function hashDaemonClientEnv(
  valueOf: EnvValueReader = readEnvValue
): string {
  const env: NodeJS.ProcessEnv = {};
  for (const key in process.env) {
    // Assigning `undefined` would still count the name.
    const value = isReflectedDaemonEnvVar(key) ? valueOf(key) : undefined;
    if (value !== undefined) {
      env[key] = value;
    }
  }
  env.NX_LOAD_DOT_ENV_FILES = normalizedLoadDotEnvFiles();
  return hashObject(env);
}

/**
 * Digest of this process's whole environment, which a plugin worker started
 * without the daemon inherits. `NX_LOAD_DOT_ENV_FILES` counts by its meaning,
 * as in `hashDaemonClientEnv`.
 */
export function hashProcessEnv(valueOf: EnvValueReader = readEnvValue): string {
  const env: NodeJS.ProcessEnv = {};
  for (const key in process.env) {
    const value = valueOf(key);
    if (value !== undefined) {
      env[key] = value;
    }
  }
  env.NX_LOAD_DOT_ENV_FILES = normalizedLoadDotEnvFiles();
  return hashObject(env);
}

/** A variable's value as a digest should count it, or `undefined` to leave it out. */
type EnvValueReader = (name: string) => string | undefined;

function readEnvValue(name: string): string | undefined {
  return process.env[name];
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

/** The env reflected into the daemon on a client's first message. */
export function getDaemonEnv(): Record<string, string> {
  return daemonEnv(process.env);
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

/** The env a started daemon gets. */
export function getDaemonSpawnEnv(): Record<string, string> {
  return daemonSpawnEnv(process.env);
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
    } else if (isReflectedDaemonEnvVar(key)) {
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
    clientEnvGeneration = advanceClientEnvGeneration();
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

/** Digest of the env variables whose change makes the daemon rebuild the graph. */
export function hashGraphEnv(): string {
  return hashObject(normalizeDaemonEnvironmentForGraph(getDaemonEnv()));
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
