import {
  READY_SIGNAL_SOCKET_ENV,
  READY_SIGNAL_TASK_ENV,
  READY_URL_ENV,
} from './readiness/ready-signal';
import { config as loadDotEnvFile, type DotenvPopulateInput } from 'dotenv';
import { expand } from 'dotenv-expand';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { ProjectGraph } from '../config/project-graph';
import type { InvocationAncestor } from '../native';
import { Task } from '../config/task-graph';
import { workspaceRoot } from '../utils/workspace-root';
import { getEnvPathsForTask } from './task-env-paths';

/**
 * Resolves the FORCE_COLOR value for forked child processes.
 *
 * When the user sets FORCE_COLOR=0, bin/nx.ts deletes it from process.env
 * (workaround for picocolors treating "0" as truthy) and saves the original
 * value in NX_ORIGINAL_FORCE_COLOR. Without this check, the undefined
 * FORCE_COLOR would default to 'true', re-enabling colors in all children.
 */
export function getForceColorForChild(): string {
  if (process.env.FORCE_COLOR !== undefined) {
    return process.env.FORCE_COLOR;
  }
  if (process.env.NX_ORIGINAL_FORCE_COLOR === '0') {
    return '0';
  }
  return 'true';
}

// ── .env parse cache ──────────────────────────────────────────────────────────
// Keyed by the joined file path(s). Invalidated when any file changes (the
// signature encodes every file's path + mtime + size + inode). We cache only
// the raw parsed key=value pairs (pre-expansion). Variable expansion (${FOO}
// substitutions) still runs live because it depends on the per-task processEnv
// context which differs between tasks.
interface DotEnvCacheEntry {
  signature: string;
  parsed: Record<string, string>;
}
const dotEnvParseCache = new Map<string, DotEnvCacheEntry>();

export function getEnvVariablesForBatchProcess(
  skipNxCache: boolean | undefined,
  captureStderr: boolean | undefined
): NodeJS.ProcessEnv {
  const res: NodeJS.ProcessEnv = {
    // User Process Env Variables override Dotenv Variables
    ...process.env,
    // Nx Env Variables overrides everything
    ...getNxEnvVariablesForForkedProcess(
      getForceColorForChild(),
      skipNxCache,
      captureStderr
    ),
    // A batch worker runs several tasks under this one env.
    NX_INVOCATION_ANCESTORS: appendInvocationAncestor(),
  };
  // NX_ORIGINAL_FORCE_COLOR is an internal signal and should not leak into child processes
  delete res.NX_ORIGINAL_FORCE_COLOR;
  // The orchestrator sets these for the one task they are meant for, so an
  // Nx run inside that task must not pass them on
  delete res[READY_SIGNAL_SOCKET_ENV];
  delete res[READY_SIGNAL_TASK_ENV];
  delete res[READY_URL_ENV];
  return res;
}

// The orchestrator now calls this eagerly during the coordinator pre-hash
// in addition to processTask (and again in hashBatchTasks), so the same
// task hits this function multiple times per run. Each call reads 3+ .env
// files from disk — memoize by task.id to skip the repeat work.
//
// Cache lifetime is the current Nx invocation: the function is only called
// from CLI/orchestrator code (not the long-lived daemon), so the map is
// scoped to a single run. Callers must not mutate the returned env — they
// already spread it into new objects before adding task-specific overrides
// (see getEnvVariablesForTask).
const taskSpecificEnvCache = new Map<string, NodeJS.ProcessEnv>();

export function getTaskSpecificEnv(task: Task, graph: ProjectGraph) {
  const cached = taskSpecificEnvCache.get(task.id);
  if (cached) return cached;

  const taskEnv = { ...getRootUnloadedEnv() };
  const env =
    process.env.NX_LOAD_DOT_ENV_FILES === 'true'
      ? loadDotEnvFilesForTask(task, graph, taskEnv)
      : // If not loading dot env files, ensure env vars created by system are still loaded
        taskEnv;
  taskSpecificEnvCache.set(task.id, env);
  return env;
}

const ROOT_DOT_ENV_FILES = ['.env', '.local.env', '.env.local'];
let rootUnloadedEnv: { signature: string; env: NodeJS.ProcessEnv } | undefined;

// process.env with the root dotenv files Nx loaded on init unloaded again. The
// same for every task, so it is kept for the life of the process and rebuilt
// when a stat shows a root file changed. Callers copy it.
function getRootUnloadedEnv(): NodeJS.ProcessEnv {
  let signature: string;
  try {
    signature = ROOT_DOT_ENV_FILES.map(
      (file) => statSignature(join(workspaceRoot, file)) ?? 'absent'
    ).join('|');
  } catch {
    return unloadDotEnvFiles({ ...process.env });
  }
  if (rootUnloadedEnv?.signature !== signature) {
    rootUnloadedEnv = { signature, env: unloadDotEnvFiles({ ...process.env }) };
  }
  return rootUnloadedEnv.env;
}

/**
 * Reconstructs, at graph-construction time, the env a task would see: the
 * root dotenv files Nx loaded at init are unloaded from the ambient env, then
 * the dotenv files the task would load (`.env.<target>`, project-scoped
 * `.env`, ...) are applied, so a task-scoped file wins over an init-time root
 * load. The unload compares values, not provenance: a variable whose value
 * differs from the root file's is kept and wins over the task files, while a
 * shell-set value equal to the root file's is unloaded like the file's own.
 *
 * `createNodes` runs before any task, so the per-task dotenv files that
 * `getTaskSpecificEnv` loads at run time are not in `process.env` yet. A plugin
 * inferring targets from a config that reads `process.env` needs those values
 * to resolve the config the way the task will. This mirrors
 * `loadDotEnvFilesForTask` but takes the target coordinates directly (there is
 * no `Task`/graph yet) and gates on `!== 'false'` rather than `=== 'true'`: the
 * `'true'` marker is only stamped once the graph exists (`run-command.ts`),
 * which is after this runs. Only the dotenv overlay is reconstructed: run-time
 * env like `NX_TASK_TARGET_*` or `NX_TASK_HASH` is not included.
 *
 * `baseEnv` is the ambient env the overlay applies to, defaulting to the live
 * `process.env`. A caller that runs config files in-process passes a snapshot
 * taken under its load lock instead: a concurrent load's transient env writes
 * would otherwise be read as ambient and mask the task files' values.
 */
export function getGraphTimeDotEnvForTask(
  projectRoot: string,
  target: string,
  configuration?: string,
  nonAtomizedTarget?: string,
  baseEnv: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv {
  // Unload the root dotenv files loaded on init of Nx so the task-scoped files win.
  const env = unloadDotEnvFiles({ ...baseEnv });
  // Fall back to the live env when the snapshot has no entry: Windows resolves
  // `process.env` case-insensitively but a plain snapshot keeps whichever
  // spelling was exported, so a lowercase opt-out is invisible here otherwise.
  if (
    (baseEnv.NX_LOAD_DOT_ENV_FILES ?? process.env.NX_LOAD_DOT_ENV_FILES) ===
    'false'
  ) {
    return env;
  }
  const dotEnvFiles = getEnvPathsForTask(
    projectRoot,
    target,
    configuration,
    nonAtomizedTarget
  );
  loadAndExpandDotEnvFile(
    dotEnvFiles.map((file) => join(workspaceRoot, file)),
    env
  );
  return env;
}

export function getEnvVariablesForTask(
  task: Task,
  taskSpecificEnv: NodeJS.ProcessEnv | undefined,
  forceColor: string | undefined,
  skipNxCache: boolean | undefined,
  captureStderr: boolean | undefined,
  outputPath: string | null,
  streamOutput: boolean | null
): NodeJS.ProcessEnv {
  const res = {
    // Start With Dotenv Variables
    ...taskSpecificEnv,
    // Nx Env Variables overrides everything
    ...getNxEnvVariablesForTask(
      task,
      forceColor,
      skipNxCache,
      captureStderr,
      outputPath,
      streamOutput
    ),
  };

  // we have to delete it because if we invoke Nx from within Nx, we need to reset those values
  if (!outputPath) {
    delete res.NX_TERMINAL_OUTPUT_PATH;
    delete res.NX_STREAM_OUTPUT;
    delete res.NX_PREFIX_OUTPUT;
  }
  // we don't reset NX_BASE or NX_HEAD because those are set by the user and should be preserved
  delete res.NX_SET_CLI;
  // NX_ORIGINAL_FORCE_COLOR is an internal signal used by getForceColorForChild()
  // and should not leak into child processes
  delete res.NX_ORIGINAL_FORCE_COLOR;
  // The orchestrator sets these for the one task they are meant for, so an
  // Nx run inside that task must not pass them on
  delete res[READY_SIGNAL_SOCKET_ENV];
  delete res[READY_SIGNAL_TASK_ENV];
  delete res[READY_URL_ENV];
  return res;
}

function getNxEnvVariablesForForkedProcess(
  forceColor: string | undefined,
  skipNxCache: boolean | undefined,
  captureStderr: boolean | undefined,
  outputPath?: string | null,
  streamOutput?: boolean | null
) {
  const env: NodeJS.ProcessEnv = {
    FORCE_COLOR: forceColor,
    NX_WORKSPACE_ROOT: workspaceRoot,
    NX_SKIP_NX_CACHE: skipNxCache ? 'true' : undefined,
  };

  if (outputPath) {
    env.NX_TERMINAL_OUTPUT_PATH = outputPath;
    if (captureStderr) {
      env.NX_TERMINAL_CAPTURE_STDERR = 'true';
    }
    if (streamOutput) {
      env.NX_STREAM_OUTPUT = 'true';
    }
  }
  return env;
}

function appendInvocationAncestor(taskId?: string): string {
  const ancestors: InvocationAncestor[] = [
    ...getInvocationAncestors(),
    { pid: process.pid, taskId },
  ];
  return JSON.stringify(ancestors);
}

/**
 * The nx processes this one is nested inside, each with the task that started
 * the next process down, outermost first. Empty for a root invocation.
 */
export function getInvocationAncestors(): InvocationAncestor[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(process.env.NX_INVOCATION_ANCESTORS ?? '[]');
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed.filter(
    (ancestor): ancestor is InvocationAncestor =>
      Number.isInteger(ancestor?.pid) &&
      ancestor.pid > 0 &&
      (ancestor.taskId === undefined || typeof ancestor.taskId === 'string')
  );
}

/**
 * Pid of the outermost nx process in this tree, which is this process when it
 * is the root.
 */
export function getInvocationRootPid(): number {
  return getInvocationAncestors()[0]?.pid ?? process.pid;
}

function getNxEnvVariablesForTask(
  task: Task,
  forceColor: string | undefined,
  skipNxCache: boolean | undefined,
  captureStderr: boolean | undefined,
  outputPath: string | null,
  streamOutput: boolean | null
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    NX_TASK_TARGET_PROJECT: task.target.project,
    NX_TASK_TARGET_TARGET: task.target.target,
    NX_TASK_TARGET_CONFIGURATION: task.target.configuration ?? undefined,
    NX_TASK_HASH: task.hash,
    NX_INVOCATION_ANCESTORS: appendInvocationAncestor(task.id),
    // used when Nx is invoked via Lerna
    LERNA_PACKAGE_NAME: task.target.project,
  };

  // TODO: remove this once we have a reasonable way to configure it
  if (task.target.target === 'test') {
    env.NX_TERMINAL_CAPTURE_STDERR = 'true';
  }

  return {
    ...getNxEnvVariablesForForkedProcess(
      forceColor,
      skipNxCache,
      captureStderr,
      outputPath,
      streamOutput
    ),
    ...env,
    // Ensure the TUI does not get spawned within the TUI if ever tasks invoke Nx again
    NX_TUI: 'false',
  };
}

/**
 * `path:mtime:size:ino` for a file that exists, `null` for one that does not.
 * Any other stat failure throws.
 */
function statSignature(file: string): string | null {
  const stat = statSync(file, { throwIfNoEntry: false });
  return stat ? `${file}:${stat.mtimeMs}:${stat.size}:${stat.ino}` : null;
}

function loadWithDotEnv(
  filename: string | string[],
  processEnv: DotenvPopulateInput,
  override: boolean
) {
  const myEnv = loadDotEnvFile({ path: filename, processEnv, override });
  return expand({ ...myEnv, processEnv });
}

/**
 * This function loads one or more .env files and expands the variables in them.
 * When multiple files are provided, all files are loaded first, then variable
 * expansion happens once with the complete set of variables. This ensures
 * cross-file variable references resolve correctly.
 * @param filename the .env file(s) to load
 * @param environmentVariables the object to load environment variables into
 * @param override whether to override existing environment variables
 *
 * Parsed file content is cached in-process, keyed by `override` and each file's
 * path, mtime, size and inode. Repeated calls for unchanged files skip the read
 * and parse.
 * Variable expansion still runs per call, since it depends on the caller's env.
 */
export function loadAndExpandDotEnvFile(
  filename: string | string[],
  environmentVariables: NodeJS.ProcessEnv,
  override = false
) {
  // dotenv treats an undefined value the same as a missing key.
  const processEnv = environmentVariables as DotenvPopulateInput;
  const files = Array.isArray(filename) ? filename : [filename];
  // Encode every file's path + mtime + size + inode so the entry invalidates
  // if any change. mtimeMs alone would miss a same-millisecond rewrite, and
  // long-lived processes (watch mode) live long enough to hit that.
  const present: string[] = [];
  const signatures: string[] = [];
  try {
    for (const file of files) {
      const signature = statSignature(file);
      if (signature !== null) {
        present.push(file);
        signatures.push(signature);
      }
    }
  } catch {
    // Could not stat a file for a reason other than its absence. Fall back to
    // dotenv's own handling, and skip caching since there is no valid
    // signature to key on.
    return loadWithDotEnv(filename, processEnv, override);
  }

  if (present.length === 0) {
    // A single named file that is missing keeps dotenv's `{ error }` result,
    // which `loadEnvVarsFile` reports for a required `envFile`. A missing
    // candidate in a list is the normal case — most tasks have no
    // `.env.<target>` — and is skipped rather than read, so the files that do
    // exist can still hit the cache.
    return Array.isArray(filename)
      ? expand({ parsed: {}, processEnv })
      : loadWithDotEnv(filename, processEnv, override);
  }

  // `override` decides which file wins a key that several of them define.
  const cacheKey = [override, ...present].join('\0');
  const signature = signatures.join('|');
  const cached = dotEnvParseCache.get(cacheKey);
  if (cached && cached.signature === signature) {
    // Cache hit: apply pre-parsed content to environmentVariables, then expand.
    // `expand` mutates the `parsed` object it is given in place, so it must
    // never see the cached object itself — hand it a copy.
    applyParsedToEnv(cached.parsed, environmentVariables, override);
    return expand({
      parsed: { ...cached.parsed },
      processEnv,
    });
  }

  // Cache miss: let dotenv read + parse the file(s), then store the parsed result.
  const myEnv = loadDotEnvFile({
    path: present,
    processEnv,
    override,
  });
  if (myEnv.parsed) {
    // Snapshot before expanding: the `expand` call below mutates `myEnv.parsed`
    // in place with this caller's substitutions, and the cache must hold the
    // raw, unexpanded pairs.
    dotEnvParseCache.set(cacheKey, { signature, parsed: { ...myEnv.parsed } });
  }
  return expand({ ...myEnv, processEnv });
}

/** Replicate dotenv's apply-to-processEnv step for cache-hit paths. */
function applyParsedToEnv(
  parsed: Record<string, string>,
  processEnv: NodeJS.ProcessEnv,
  override: boolean
) {
  for (const key of Object.keys(parsed)) {
    if (override || !Object.prototype.hasOwnProperty.call(processEnv, key)) {
      processEnv[key] = parsed[key];
    }
  }
}

/**
 * This function unloads a .env file and removes the variables in it from the environmentVariables.
 * @param filename
 * @param environmentVariables
 */
export function unloadDotEnvFile(
  filename: string,
  environmentVariables: NodeJS.ProcessEnv,
  override = false
) {
  const parsedDotEnvFile: NodeJS.ProcessEnv = {};
  if (statSignature(filename) === null) return;
  loadAndExpandDotEnvFile(filename, parsedDotEnvFile, override);
  Object.keys(parsedDotEnvFile).forEach((envVarKey) => {
    if (environmentVariables[envVarKey] === parsedDotEnvFile[envVarKey]) {
      delete environmentVariables[envVarKey];
    }
  });
}

export function getOwnerTargetForTask(
  task: Task,
  graph: ProjectGraph
): [string, string?] {
  const project = graph.nodes[task.target.project];
  if (project.data.metadata?.targetGroups) {
    for (const targets of Object.values(project.data.metadata.targetGroups)) {
      if (targets.includes(task.target.target)) {
        for (const target of targets) {
          // a target group can name a target the project does not define —
          // inference plugins build the group and the targets separately, so
          // the two can disagree. skip the phantom rather than dereferencing it.
          const nonAtomizedTarget =
            project.data.targets?.[target]?.metadata?.nonAtomizedTarget;
          if (nonAtomizedTarget) {
            return [target, nonAtomizedTarget];
          }
        }
      }
    }
  }
  return [task.target.target];
}

export function getEnvFilesForTask(task: Task, graph: ProjectGraph): string[] {
  const [target, nonAtomizedTarget] = getOwnerTargetForTask(task, graph);

  return getEnvPathsForTask(
    task.projectRoot,
    target,
    task.target.configuration,
    nonAtomizedTarget
  );
}

function loadDotEnvFilesForTask(
  task: Task,
  graph: ProjectGraph,
  environmentVariables: NodeJS.ProcessEnv
) {
  const dotEnvFiles = getEnvFilesForTask(task, graph);
  loadAndExpandDotEnvFile(
    dotEnvFiles.map((file) => join(workspaceRoot, file)),
    environmentVariables
  );
  return environmentVariables;
}

function unloadDotEnvFiles(environmentVariables: NodeJS.ProcessEnv) {
  for (const file of ['.env', '.local.env', '.env.local']) {
    unloadDotEnvFile(join(workspaceRoot, file), environmentVariables);
  }
  return environmentVariables;
}
