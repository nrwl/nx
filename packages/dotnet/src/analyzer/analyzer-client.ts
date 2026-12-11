import { existsSync } from 'node:fs';
import { join, posix } from 'node:path';
import {
  escapeGlob,
  logger,
  parseJson,
  workspaceRoot,
  ProjectConfiguration,
  hashArray,
} from '@nx/devkit';
import {
  hashWithWorkspaceContext,
  globWithWorkspaceContext,
  workspaceDataDirectory,
  hashObject,
  hashFile,
  isCI,
  killChildOnHostExit,
  killProcessTreeGraceful,
  PluginCache,
  safeSpawn,
} from '@nx/devkit/internal';

const DEFAULT_ANALYSIS_TIMEOUT_SECONDS = isCI() ? 600 : 120;
// setTimeout silently clamps a delay past the 32-bit signed max to 1ms, which
// would abort immediately — the opposite of what a large value asks for.
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

// Thrown when a newer analysis supersedes an in-flight one. Callers swallow it
// rather than surfacing an internal string to the user.
export const ANALYZER_CANCELLED_MESSAGE = 'Analyzer run was cancelled';

// safeSpawn runs a bare `dotnet` through cmd.exe on Windows, which reports a
// missing command as this exit code rather than an ENOENT spawn error.
const WINDOWS_COMMAND_NOT_FOUND_EXIT_CODE = 9009;

const DOTNET_NOT_FOUND_MESSAGE =
  'The .NET CLI (`dotnet`) was not found, so the @nx/dotnet plugin cannot analyze .NET projects.\n' +
  '  1. Install the .NET SDK from https://dotnet.microsoft.com/download and make sure `dotnet` is on your PATH.\n' +
  '  2. To skip .NET projects instead, set NX_DOTNET_DISABLE=true to disable the .NET plugin entirely.';

function isDotnetNotFound(error: unknown, exitCode: number | null): boolean {
  return (
    (error as NodeJS.ErrnoException).code === 'ENOENT' ||
    (process.platform === 'win32' &&
      exitCode === WINDOWS_COMMAND_NOT_FOUND_EXIT_CODE)
  );
}

let currentAbortController: AbortController | undefined;

/**
 * Cancel any in-flight analyzer process. Safe to call even if nothing is running.
 */
export function cancelPendingAnalysis(): void {
  if (currentAbortController) {
    currentAbortController.abort('cancelled');
    currentAbortController = undefined;
  }
}

export function getAnalysisTimeoutMs(): number {
  const envTimeout = process.env.NX_DOTNET_PROJECT_GRAPH_TIMEOUT;
  if (envTimeout) {
    const parsed = Number(envTimeout);
    if (!Number.isNaN(parsed) && parsed > 0) {
      return Math.min(parsed * 1000, MAX_TIMEOUT_MS);
    }
  }
  return DEFAULT_ANALYSIS_TIMEOUT_SECONDS * 1000;
}

export interface AnalysisSuccessResult {
  // Maps project file path -> node configuration
  nodesByFile: Record<string, ProjectConfiguration>;
  // Maps project root -> referenced project roots
  referencesByRoot: Record<
    string,
    { refs: string[]; sourceConfigFile: string }
  >;
  // Every workspace file MSBuild read during evaluation, workspace-relative.
  // Arbitrary imports are only known after evaluating, so the cache key is
  // completed from the previous result rather than from the glob.
  evaluationInputs?: string[];
  // Each project's absolute project.assets.json, and whether its evaluation imported
  // restore output. Restore output is gitignored, so the workspace context cannot hash
  // it, yet restoring changes what evaluation reports.
  restoreMarkers?: RestoreMarker[];
  // Each project's variant fingerprints, keyed by framework or `framework|rid`. A refresh
  // whose fingerprints differ means more than the exclusions changed.
  variantFingerprints?: Record<string, Record<string, string>>;
  /**
   * Project roots whose targets were derived from C# sources rather than from
   * project files alone: projects that opted into splitting and ran discovery,
   * whether or not it produced targets.
   *
   * Absent (not empty) when no project ran discovery, both so that output from an older
   * analyzer still parses and so the common case is trivially detectable.
   */
  atomizedRoots?: string[];
  /**
   * Workspace-relative paths of sources that fed discovery but sit outside their
   * project's directory — linked or shared files.
   *
   * `atomizedRoots` is hashed as a per-root glob, which by construction cannot
   * reach these, so they are hashed alongside it.
   */
  atomizedExternalSources?: string[];
}
export interface RestoreMarker {
  path: string;
  restored: boolean;
}
export interface AnalysisErrorResult {
  error: Error;
}
export type AnalysisResult = AnalysisSuccessResult | AnalysisErrorResult;

/**
 * Options passed to the MSBuild analyzer.
 * These are the target names that the analyzer will use to generate targets.
 */
export interface DotNetAnalyzerOptions {
  ridVariants?: boolean;
  tfmVariants?: boolean;
  buildTargetName?: string;
  testTargetName?: string;
  cleanTargetName?: string;
  restoreTargetName?: string;
  publishTargetName?: string;
  packTargetName?: string;
  /**
   * Name of the atomized parent target. Undefined disables test splitting
   * entirely, which is the default.
   */
  testCiTargetName?: string;
  /** Pre-derived group name; the analyzer does not compute one. */
  testCiGroupName?: string;
  testCiSplitBy?: 'class' | 'method';
}

/**
 * A cached analysis plus the hash of the C# sources it was derived from.
 *
 * `sourceHash` is null whenever no project ran discovery, which is both the common case
 * and the cheap one: no glob hashing is performed on write or on read.
 */
interface CachedAnalysis {
  result: AnalysisSuccessResult;
  sourceHash: string | null;
}

interface AnalyzerCache {
  hash: string;
  inputsHash: string;
  result: AnalysisResult;
  sourcesByProject?: Record<string, string>;
  sourceHash: string | null;
}

interface PersistedAnalysis {
  result: AnalysisSuccessResult;
  inputsHash: string;
  sourcesByProject: Record<string, string>;
  sourceHash: string | null;
}

interface ExclusionRequest {
  projectFile: string;
  runtimes: Record<string, string[]>;
}

interface ExclusionRefresh {
  exclusions: Record<string, Record<string, string[]>>;
  fingerprints: Record<string, Record<string, string>>;
}

interface ProjectInventory {
  // Non-source paths under the analyzed project directories, part of the analysis key.
  paths: string[];
  // A hash of each project file's source paths, checked per project after a key hit.
  sourcesByProject: Record<string, string>;
}

let cache: AnalyzerCache | null = null;

/**
 * Get the path to the msbuild-analyzer executable
 */
function getAnalyzerPath(): string {
  const executableName = 'MsbuildAnalyzer.dll';

  const possiblePaths = [
    // When running from dist/packages/dotnet
    join(__dirname, '..', 'lib', executableName),
    // When running from packages/dotnet/src (development)
    join(__dirname, 'lib', executableName),
  ];

  for (const path of possiblePaths) {
    if (existsSync(path)) {
      return path;
    }
  }

  throw new Error(
    `msbuild-analyzer not found at any expected location. Please build it first with: nx run dotnet:copy-assets`
  );
}

/**
 * Hash every file that affects MSBuild evaluation — project files plus the Directory.*
 * matches surfaced by the createNodesV2 glob. The analyzer partitions the same list on
 * its side, so we don't classify it here.
 */
async function calculateProjectFilesHash(files: string[]): Promise<string> {
  return await hashWithWorkspaceContext(workspaceRoot, files);
}

/**
 * Hash of the files a previous evaluation reported reading, plus each project's
 * restore state as given by `isRestored`. Empty when the result carries neither,
 * so a result from an older analyzer never matches and is re-run once.
 */
async function calculateEvaluationInputsHash(
  result: AnalysisSuccessResult,
  isRestored: (marker: RestoreMarker) => boolean
): Promise<string> {
  const inputs = result.evaluationInputs ?? [];
  const inputsHash =
    inputs.length === 0
      ? ''
      : await hashWithWorkspaceContext(workspaceRoot, inputs);
  const restored = (result.restoreMarkers ?? [])
    .map((marker) => (isRestored(marker) ? '1' : '0'))
    .join('');
  return restored ? `${inputsHash}|restored:${restored}` : inputsHash;
}

const restoredWhenEvaluated = (marker: RestoreMarker) => marker.restored;
const restoredNow = (marker: RestoreMarker) => existsSync(marker.path);

/**
 * Joins a project root and a glob pattern, the way `{projectRoot}` inputs are
 * expanded for ordinary task hashing.
 */
function rootGlob(root: string, pattern: string): string {
  const combined = `${root}/${pattern}`;
  // Same problem Nx's own {projectRoot} substitution hits in task-hasher.ts:
  // a workspace-root project's root is ".", and "./**" matches nothing.
  return combined.startsWith('./') ? combined.slice(2) : combined;
}

/**
 * Hash the C# sources of every project that ran test discovery.
 *
 * Atomized targets are derived from the test classes and methods declared in a
 * project's sources, but `calculateProjectFilesHash` only covers project files.
 * Without this, adding or removing a test would leave the cached analysis in
 * place and the new test would silently never get a target.
 *
 * Returns null when no project ran discovery, which skips the work entirely — the point
 * being that a workspace which never opts in pays nothing for this.
 *
 * All roots go into a single glob group on purpose. The underlying native
 * implementation walks the whole file list once per group, so grouping per
 * project root would make this O(roots x files) instead of O(files).
 */
async function computeSourceHash(
  result: AnalysisSuccessResult
): Promise<string | null> {
  if (!result.atomizedRoots?.length) {
    return null;
  }

  const rootsHash = await hashWithWorkspaceContext(
    workspaceRoot,
    result.atomizedRoots.map((root) => rootGlob(root, '**/*.cs'))
  );

  // Discovery reads MSBuild's Compile items, which can point outside the
  // project. A linked test file would otherwise change the discovered units
  // without changing this hash. Hashed by exact path rather than folded into
  // the glob group above: these are literal paths, not patterns, and one
  // containing a glob metacharacter (*, !, {, ...) would silently change
  // which files the group matches.
  const externalHashes = (result.atomizedExternalSources ?? []).map(
    (relativePath) => hashFile(join(workspaceRoot, relativePath)) ?? ''
  );

  return externalHashes.length === 0
    ? rootsHash
    : hashArray([rootsHash, ...externalHashes]);
}

/**
 * Whether a cached analysis still reflects what is on disk.
 *
 * A null `sourceHash` means the analysis did not depend on C# sources, so the
 * project-files hash the entry is keyed by is already sufficient.
 */
async function isSourceHashCurrent(
  sourceHash: string | null,
  result: AnalysisSuccessResult
): Promise<boolean> {
  if (sourceHash === null) {
    return true;
  }

  return sourceHash === (await computeSourceHash(result));
}

/**
 * Whether a cached analysis still reflects what is on disk: both the files the
 * evaluation read and, for projects that split, the sources those targets came
 * from.
 */
async function isStillValid(
  entry:
    | {
        result: AnalysisResult;
        inputsHash: string;
        sourceHash: string | null;
      }
    | undefined
): Promise<boolean> {
  return (
    entry?.result !== undefined &&
    isAnalysisSuccessResult(entry.result) &&
    entry.inputsHash ===
      (await calculateEvaluationInputsHash(entry.result, restoredNow)) &&
    (await isSourceHashCurrent(entry.sourceHash, entry.result))
  );
}

/**
 * Run the msbuild-analyzer and return the results.
 * Uses stdin for large file lists to avoid ARG_MAX issues.
 */
async function runAnalyzer(
  files: string[],
  options?: DotNetAnalyzerOptions
): Promise<AnalysisSuccessResult> {
  if (files.length === 0) {
    return { nodesByFile: {}, referencesByRoot: {} };
  }
  // The first line is always written, empty when there are no options, so the
  // analyzer never has to infer whether one was sent. The analyzer partitions
  // paths by filename, so everything goes in one block.
  return spawnAnalyzer(
    [],
    [options ? JSON.stringify(options) : '', ...files].join('\n')
  );
}

/**
 * Recompute the variant exclusions of projects whose source paths changed, without
 * building the project graph.
 */
async function refreshExclusions(
  requests: ExclusionRequest[]
): Promise<ExclusionRefresh> {
  return spawnAnalyzer<ExclusionRefresh>(
    ['--exclusions'],
    JSON.stringify(requests)
  );
}

async function spawnAnalyzer<T extends object = AnalysisSuccessResult>(
  modeArgs: string[],
  input: string
): Promise<T> {
  const analyzerPath = getAnalyzerPath();

  // Set environment variables for the analyzer process
  const env = { ...process.env };

  // TODO(@AgentEnder): Remove this if anyone reports issues with being unable
  // to locate the .NET runtime, currently I'm not hitting the issue but when I was
  // this solved it, and it took a deal of effort to track down so I'm leaving it here commented for now.
  // In Nx 23, if no one has reported the issue, its probably safe to remove.
  //
  // On macOS/Linux, set library path to help find libhostfxr.dylib
  // if (process.platform === 'darwin' || process.platform === 'linux') {
  //   const dotnetRoot = process.env.DOTNET_ROOT || '/usr/local/share/dotnet';
  //   const hostFxrPath = join(dotnetRoot, 'host', 'fxr');

  //   if (existsSync(hostFxrPath)) {
  //     const versions = readdirSync(hostFxrPath);
  //     if (versions.length > 0) {
  //       // Use the latest version
  //       const latestVersion = versions.sort().reverse()[0];
  //       const fxrDir = join(hostFxrPath, latestVersion);

  //       const envVar =
  //         process.platform === 'darwin'
  //           ? 'DYLD_FALLBACK_LIBRARY_PATH'
  //           : 'LD_LIBRARY_PATH';
  //       const currentValue = env[envVar];
  //       env[envVar] = currentValue ? `${fxrDir}:${currentValue}` : fxrDir;
  //     }
  //   }
  // }

  // Nothing here may contain a double quote: on Windows `safeSpawn` routes a bare binary
  // name through cmd.exe, whose quoting cannot express one, so it refuses the argument.
  // That is why the options JSON goes over stdin instead (see below).
  const args = [analyzerPath, workspaceRoot, ...modeArgs];

  // Cancel any in-flight analyzer from a previous call, then create a fresh controller.
  cancelPendingAnalysis();
  const controller = new AbortController();
  currentAbortController = controller;
  const signal = controller.signal;
  const timeoutMs = getAnalysisTimeoutMs();
  const timeoutSeconds = timeoutMs / 1000;
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let stdout = '';
  let stderr = '';
  let exitCode: number | null = null;
  try {
    await new Promise<void>((resolve, reject) => {
      const child = safeSpawn('dotnet', args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        env,
      });
      // A plugin worker torn down by `nx reset` would otherwise orphan the analyzer.
      killChildOnHostExit(child);

      // On abort, kill the process tree and settle immediately — a wedged
      // process that outlives the kill signal would otherwise keep this
      // promise pending and the abort error would never surface.
      const onAbort = () => {
        if (child.pid) {
          killProcessTreeGraceful(child.pid).catch(() => {});
        }
        reject(new Error('Analyzer aborted'));
      };
      signal.addEventListener('abort', onAbort, { once: true });

      child.stdout?.setEncoding('utf-8');
      child.stderr?.setEncoding('utf-8');
      child.stdout?.on('data', (data) => {
        stdout += data;
      });
      child.stderr?.on('data', (data) => {
        stderr += data;
      });

      child.on('error', (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      });

      child.on('close', (code) => {
        signal.removeEventListener('abort', onAbort);
        exitCode = code;
        if (code === 0) {
          resolve();
        } else {
          reject(new Error(`Analyzer exited with code ${code}: ${stderr}`));
        }
      });

      // EPIPE if the analyzer dies early. Surfaced via `close` only when the
      // child also exits non-zero; a stdin error with a clean exit means the
      // analyzer read a truncated file list.
      child.stdin?.on('error', () => {});
      child.stdin?.end(input);
    });
  } catch (error) {
    if (signal.reason === 'cancelled') {
      throw new Error(ANALYZER_CANCELLED_MESSAGE);
    }
    if (signal.aborted) {
      throw new Error(
        `msbuild-analyzer timed out after ${timeoutSeconds} ${timeoutSeconds === 1 ? 'second' : 'seconds'}.\n` +
          `  1. Set the environment variable NX_DOTNET_PROJECT_GRAPH_TIMEOUT to a higher value (in seconds) to increase the timeout.\n` +
          `  2. If the issue persists, set NX_DOTNET_DISABLE=true to disable the .NET plugin entirely.`
      );
    }
    if (isDotnetNotFound(error, exitCode)) {
      throw new Error(DOTNET_NOT_FOUND_MESSAGE);
    }
    const err = error as { stderr?: string; message: string };
    const stderrAlreadyInMessage = err.message.includes(stderr);
    if (stderr && !stderrAlreadyInMessage) {
      logger.error(`msbuild-analyzer error: ${stderr}`);
    }
    throw new Error(
      `Failed to run msbuild-analyzer: ${err.message}${
        stderr && !stderrAlreadyInMessage ? `\n${stderr}` : ''
      }`
    );
  } finally {
    clearTimeout(timer);
    // Drop the settled controller so a later cancelPendingAnalysis() cannot
    // abort a run that already finished.
    if (currentAbortController === controller) {
      currentAbortController = undefined;
    }
  }

  // Output stderr (includes performance logs when NX_PERF_LOGGING=true)
  if (stderr) {
    console.error(stderr);
  }

  try {
    // parseJson over JSON.parse: on malformed output it reports line:column with
    // a code frame, where JSON.parse gives only a character offset.
    return parseJson<T>(stdout);
  } catch (error) {
    throw new Error(
      `Failed to parse msbuild-analyzer output: ${(error as Error).message}`
    );
  }
}

const SOURCE_PATH = /\.(cs|fs|vb|resx)$/;
const EXCLUSION_PREFIX = '!{projectRoot}/';

// Variant inputs exclude files a framework does not compile. Whether a file is
// compiled can depend on another file existing (an `Exists()` condition), which
// no import records. Adding or removing a non-source path under a project
// directory re-runs the analysis. Adding or removing a source path re-evaluates
// only that project's variants, and re-runs the whole analysis only when more
// than their exclusions changed. Not tracked: a gitignored path or a path outside
// the project directories. Only project files set the directories, so a root .editorconfig
// or global.json does not widen the inventory to the whole workspace.
async function inventoryProjectDirectories(
  files: string[]
): Promise<ProjectInventory> {
  const projectFiles = files.filter((file) => /\.(cs|fs|vb)proj$/.test(file));
  const directories = [
    ...new Set(projectFiles.map((file) => posix.dirname(file))),
  ];
  if (directories.length === 0) {
    return { paths: [], sourcesByProject: {} };
  }
  const all = (
    await globWithWorkspaceContext(
      workspaceRoot,
      directories.map((directory) =>
        directory === '.' ? '**/*' : `${escapeGlob(directory)}/**/*`
      )
    )
  ).sort();
  const sources = all.filter((path) => SOURCE_PATH.test(path));
  return {
    paths: all.filter((path) => !SOURCE_PATH.test(path)),
    sourcesByProject: Object.fromEntries(
      projectFiles.map((file) => [
        file,
        hashObject(pathsUnder(sources, posix.dirname(file))),
      ])
    ),
  };
}

// `sorted` is in code-unit order, so the paths under a directory are one contiguous run.
function pathsUnder(sorted: string[], directory: string): string[] {
  if (directory === '.') {
    return sorted;
  }
  const prefix = `${directory}/`;
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (sorted[middle] < prefix) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  let end = low;
  while (end < sorted.length && sorted[end].startsWith(prefix)) {
    end++;
  }
  return sorted.slice(low, end);
}

function exclusionRequests(
  result: AnalysisSuccessResult,
  projectFiles: string[]
): ExclusionRequest[] {
  return projectFiles.flatMap((projectFile) => {
    const targets = Object.values(
      result.nodesByFile[projectFile]?.targets ?? {}
    );
    if (!targets.some((target) => target.metadata?.targetFramework)) {
      return [];
    }
    const runtimes: Record<string, string[]> = {};
    for (const { metadata } of targets) {
      if (metadata?.targetFramework && metadata.runtimeIdentifier) {
        const rids = (runtimes[metadata.targetFramework] ??= []);
        if (!rids.includes(metadata.runtimeIdentifier)) {
          rids.push(metadata.runtimeIdentifier);
        }
      }
    }
    return [{ projectFile, runtimes }];
  });
}

// The refresh stands in for a full analysis only when every variant it re-evaluated
// still has the facts its targets were built from, and no framework came or went.
function assertOnlyExclusionsChanged(
  result: AnalysisSuccessResult,
  projectFile: string,
  fresh: Record<string, string> | undefined
): void {
  const cached = result.variantFingerprints?.[projectFile] ?? {};
  const frameworks = (fingerprints: Record<string, string>) =>
    Object.keys(fingerprints)
      .filter((key) => !key.includes('|'))
      .sort()
      .join(';');
  if (
    !fresh ||
    frameworks(fresh) !== frameworks(cached) ||
    Object.entries(fresh).some(([key, value]) => cached[key] !== value)
  ) {
    throw new Error(
      `More than the variant exclusions of ${projectFile} changed`
    );
  }
}

function applyExclusions(
  result: AnalysisSuccessResult,
  requests: ExclusionRequest[],
  refresh: ExclusionRefresh
): AnalysisSuccessResult {
  const nodesByFile = { ...result.nodesByFile };
  for (const { projectFile } of requests) {
    assertOnlyExclusionsChanged(
      result,
      projectFile,
      refresh.fingerprints[projectFile]
    );
    const byVariant = refresh.exclusions[projectFile];
    if (!byVariant) {
      throw new Error(`No exclusions were refreshed for ${projectFile}`);
    }
    const node = nodesByFile[projectFile];
    nodesByFile[projectFile] = {
      ...node,
      targets: Object.fromEntries(
        Object.entries(node.targets ?? {}).map(([name, target]) => {
          const { targetFramework, runtimeIdentifier } = target.metadata ?? {};
          if (!targetFramework || !target.inputs) {
            return [name, target];
          }
          const variant = runtimeIdentifier
            ? `${targetFramework}|${runtimeIdentifier}`
            : targetFramework;
          if (!byVariant[variant]) {
            throw new Error(
              `No exclusions were refreshed for ${projectFile} ${variant}`
            );
          }
          return [
            name,
            {
              ...target,
              inputs: withExclusions(target.inputs, byVariant[variant]),
            },
          ];
        })
      ),
    };
  }
  return { ...result, nodesByFile };
}

// Exclusions sit right after the `^` dependency input, where the analyzer writes them.
function withExclusions<T>(inputs: T[], exclusions: string[]): T[] {
  const isExclusion = (input: T) =>
    typeof input === 'string' && input.startsWith(EXCLUSION_PREFIX);
  const first = inputs.findIndex(isExclusion);
  const at =
    first >= 0
      ? first
      : inputs.findIndex(
          (input) => typeof input === 'string' && input.startsWith('^')
        ) + 1;
  const kept = inputs.filter((input) => !isExclusion(input));
  return [...kept.slice(0, at), ...(exclusions as T[]), ...kept.slice(at)];
}

/**
 * Get project analysis results for the given project files.
 * Results are cached on the content of the glob-matched files, the analyzer binary,
 * the options and, with variants on, the non-source paths under the analyzed
 * project directories. A project whose source paths changed since then has its
 * variants re-evaluated, and only their exclusions are patched when nothing else
 * they were built from changed. This should be called by createNodes to
 * populate the cache.
 */
export async function analyzeProjects(
  files: string[],
  options?: DotNetAnalyzerOptions
): Promise<AnalysisResult> {
  const inventory: ProjectInventory =
    options?.tfmVariants === false
      ? { paths: [], sourcesByProject: {} }
      : await inventoryProjectDirectories(files);
  const filesHash = hashObject({
    files: await calculateProjectFilesHash(files),
    analyzer: hashFile(getAnalyzerPath()),
    options,
    itemPaths: inventory.paths,
  });

  // Reading the persisted cache parses every stored analysis, so wait for a memory miss.
  let persistedCache: PluginCache<PersistedAnalysis> | undefined;
  const analyzerCache = () =>
    (persistedCache ??= new PluginCache<PersistedAnalysis>(
      join(workspaceDataDirectory, `dotnet-${hashObject(options)}.hash`)
    ));
  const remember = (entry: PersistedAnalysis) => {
    cache = { hash: filesHash, ...entry };
    analyzerCache().set(filesHash, entry);
    analyzerCache().writeToDisk();
  };

  // Reuse the cached result while that key and every file the previous
  // evaluation imported are unchanged.
  const reusable = await findReusableAnalysis(filesHash, analyzerCache);
  if (reusable) {
    const stale = Object.keys(inventory.sourcesByProject).filter(
      (file) =>
        reusable.sourcesByProject[file] !== inventory.sourcesByProject[file]
    );
    if (stale.length === 0) {
      cache = { hash: filesHash, ...reusable };
      return reusable.result;
    }
    try {
      const requests = exclusionRequests(reusable.result, stale);
      const result =
        requests.length === 0
          ? reusable.result
          : applyExclusions(
              reusable.result,
              requests,
              await refreshExclusions(requests)
            );
      remember({
        result,
        inputsHash: reusable.inputsHash,
        sourcesByProject: inventory.sourcesByProject,
        sourceHash: reusable.sourceHash,
      });
      return result;
    } catch (error) {
      if ((error as Error).message === ANALYZER_CANCELLED_MESSAGE) {
        return { error: error as Error };
      }
      logger.verbose(
        `Refreshing .NET variant exclusions failed, re-running the analysis: ${(error as Error).message}`
      );
    }
  }

  // Run the analyzer
  try {
    const result = await runAnalyzer(files, options);
    const inputsHash = await calculateEvaluationInputsHash(
      result,
      restoredWhenEvaluated
    );
    const sourceHash = await computeSourceHash(result);
    remember({
      result,
      inputsHash,
      sourcesByProject: inventory.sourcesByProject,
      sourceHash,
    });
    return result;
  } catch (error) {
    const err = error as Error;
    // We save the error result in the local cache to avoid getting
    // a different error when reading the cached result to createDependencies.
    // Instead, we'll find a cached error and know that it was printed earlier.
    // We DO NOT save error results to the on-disk cache to allow retries without
    // running `nx reset`
    const errorResult: AnalysisErrorResult = {
      error: err,
    };
    // A superseded run is not a result: caching it would hand the sentinel to
    // createDependencies via readCachedAnalysisResult().
    if (err.message !== ANALYZER_CANCELLED_MESSAGE) {
      cache = {
        hash: filesHash,
        inputsHash: '',
        sourceHash: null,
        result: errorResult,
      };
    }
    return errorResult;
  }
}

async function findReusableAnalysis(
  filesHash: string,
  analyzerCache: () => PluginCache<PersistedAnalysis>
): Promise<PersistedAnalysis | undefined> {
  // NOTE: We don't read from the cache here if it's an error result,
  // to allow retrying analysis in case of transient errors or errors fixed
  // that may not be reflected in the hash (like setting an env var).
  if (
    cache?.hash === filesHash &&
    cache.sourcesByProject &&
    isAnalysisSuccessResult(cache.result)
  ) {
    const entry = {
      result: cache.result,
      inputsHash: cache.inputsHash,
      sourcesByProject: cache.sourcesByProject,
      sourceHash: cache.sourceHash,
    };
    if (await isStillValid(entry)) {
      return entry;
    }
  }
  const persisted = analyzerCache().get(filesHash);
  return persisted?.sourcesByProject && (await isStillValid(persisted))
    ? persisted
    : undefined;
}

/**
 * Read the cached analysis results without running the analyzer.
 * This should be called by createDependencies, which always runs after createNodes.
 * If the cache is empty, returns an empty result (this shouldn't happen in normal operation).
 */
export function readCachedAnalysisResult(): AnalysisResult {
  if (cache) {
    return cache.result;
  }

  // This shouldn't happen since createNodes always runs first
  throw new Error(
    'Analysis result cache is empty. Ensure that analyzeProjects() is called before readCachedAnalysisResult().'
  );
}

/**
 * Clear the cache (useful for testing)
 */
export function clearCache(): void {
  cache = null;
}

export function isAnalysisErrorResult(
  result: AnalysisResult
): result is AnalysisErrorResult {
  return 'error' in result;
}

export function isAnalysisSuccessResult(
  result: AnalysisResult
): result is AnalysisSuccessResult {
  return !('error' in result);
}
