import { Socket } from 'net';
import { performance } from 'perf_hooks';
import { readNxJson } from '../../config/nx-json';
import { FileData, FileMap, ProjectGraph } from '../../config/project-graph';
import { ProjectConfiguration } from '../../config/workspace-json-project-json';
import { hashArray, hashObject } from '../../hasher/file-hasher';
import { NxWorkspaceFilesExternals } from '../../native-bindings';
import type {
  ChangeBatch,
  ProjectGraphStatus,
  WorkspaceContext,
} from '../../native-bindings';
import { buildProjectGraphUsingProjectFileMap as buildProjectGraphUsingFileMap } from '../../project-graph/build-project-graph';
import {
  type NativeConfigurationError,
  type NativeGraphBuild,
  type NativeGraphOutput,
  type NativeProjectGraphError,
  toProjectGraphErrors,
} from '../../project-graph/build-project-graph-native';
import {
  currentProjectGraphFromEngine,
  disposeNativeProjectGraphEngine,
  invalidateNativeProjectGraph,
  leavesEngineForTs,
  retryNativeProjectGraph,
  usesNativeProjectGraphEngine,
  watchProjectGraphWithEngine,
} from '../../project-graph/native-project-graph-engine';
import {
  coerceToError,
  DaemonProjectGraphError,
  ProjectConfigurationsError,
  type ProjectGraphErrorTypes,
  isAggregateProjectGraphError,
} from '../../project-graph/error-types';
import { updateFileMap } from '../../project-graph/file-map-utils';
import {
  type AnyFileMapCache,
  isCacheStale,
  isNativeFileMapCache,
  type NativeFileMapCache,
  nxProjectGraph,
  readFileMapCache,
  writeCache,
  writeCacheIfStale,
  writeNativeCache,
  nxFileMap,
} from '../../project-graph/nx-deps-cache';
import { serializeNativeGraph } from '../../native-bindings';
import {
  getPlugins,
  getPluginsSeparated,
  SeparatedPlugins,
} from '../../project-graph/plugins/get-plugins';
import type { LoadedNxPlugin } from '../../project-graph/plugins/loaded-nx-plugin';
import { ConfigurationResult } from '../../project-graph/utils/project-configuration-utils';
import { ConfigurationSourceMaps } from '../../project-graph/utils/project-configuration/source-maps';
import {
  retrieveProjectConfigurations,
  retrieveWorkspaceFiles,
} from '../../project-graph/utils/retrieve-workspace-files';
import { fileExists } from '../../utils/fileutils';
import {
  getNxWorkspaceFilesFromContext,
  isEmptyBatch,
  isWatchingWorkspaceContext,
  resetWorkspaceContext,
  settleWorkspaceContext,
  takeAppliedWorkspaceChanges,
  updateFilesInContext,
} from '../../utils/workspace-context';
import { cacheDirectoryForWorkspace } from '../../utils/cache-directory';
import { workspaceRoot } from '../../utils/workspace-root';
import { createSerializableError } from '../../utils/serializable-error';
import { ProgressTopics } from '../../utils/progress-topics';
import {
  subscribeClientToTopic,
  unsubscribeClientFromTopic,
} from './client-socket-context';
import {
  clearDotEnvFileHashes,
  drainPendingDotEnvEvents,
  hasPendingDotEnvEvidence,
  hasRelevantPendingDotEnvEvidence,
} from './dotenv-graph-changes';
import { notifyFileChangeListeners } from './file-watching/file-change-events';
import { notifyFileWatcherSockets } from './file-watching/file-watcher-sockets';
import { notifyProjectGraphListenerSockets } from './project-graph-listener-sockets';
import { changedPaths, fileNames } from './restart-checks';
import { serverLogger } from '../logger';

type SerializedProjectGraph =
  | {
      error: null;
      projectGraph: ProjectGraph;
      /** Unset when the Rust daemon builds and persists the graph. */
      projectFileMapCache: AnyFileMapCache | null;
      serializedProjectGraph: string;
      serializedSourceMaps: string;
      sourceMaps: ConfigurationSourceMaps;
      rustReferences: NxWorkspaceFilesExternals | null;
      /** The Rust build's serialized graph; unset on the TS path. */
      nativeOutput?: NativeGraphOutput;
    }
  | {
      error: Error;
      projectGraph: null;
      projectFileMapCache: null;
      serializedProjectGraph: null;
      serializedSourceMaps: null;
      sourceMaps: null;
      rustReferences: null;
    };

let cachedSerializedProjectGraphPromise:
  | Promise<SerializedProjectGraph>
  | null
  | undefined;
/** `fileMap` is unset when only the Rust assembler reads the files. */
export let fileMapWithFiles:
  | {
      fileMap: FileMap | undefined;
      rustReferences: NxWorkspaceFilesExternals | undefined;
    }
  | undefined;
export let currentProjectFileMapCache: AnyFileMapCache | undefined;
export let currentProjectGraph: ProjectGraph | undefined;
export let currentSourceMaps: ConfigurationSourceMaps | undefined;

// Maps file path to a version counter that increments on each modification.
// This lets us detect mid-flight re-modifications when clearing processed files.
const collectedUpdatedFiles = new Map<
  string,
  { version: number; hash: string }
>();
const collectedDeletedFiles = new Map<string, number>();

const projectGraphRecomputationListeners = new Set<
  (
    projectGraph: ProjectGraph,
    sourceMaps: ConfigurationSourceMaps | null,
    error: Error | null
  ) => void
>();
let storedWorkspaceConfigHash: string | undefined;
let fileChangeCounter = 0;
let inFlightRecomputation: { fileChangeVersion: number } | null = null;
let recomputationGeneration = 0;

// The graph the settled cached promise serves, with the generation its
// computation claimed. Set only when a computation's own success becomes the
// cached result; any newer kickoff or invalidation clears it, so non-null
// means the cached promise is settled and this is exactly what it serves. The
// warm-reuse dotenv check classifies against this, never against
// `currentProjectGraph`: a slow stale computation overwrites that after the
// winner settles and only then chains away. The candidate is written by the
// computation itself (which knows its generation) and promoted by
// kickOffRecompute after the outer plugin-hash and cached-pointer identity
// checks, which can still reject the result.
type ServedGraphState = { graph: ProjectGraph | null; generation: number };
let servedGraphState: ServedGraphState | null = null;
let servedGraphCandidate: ServedGraphState | null = null;

// True after the first successful persistProjectGraphToDisk call. Until
// that happens, "project-graph.json missing on disk" is the expected
// state (we just haven't written it yet) and must not trigger a reset.
let cacheHasBeenPersisted = false;

/**
 * Freshness-gated recompute. Each IIFE snapshots the nx.json `plugins`
 * hash at kickoff and re-reads at commit; if it changed mid-flight, bail
 * and kick a successor instead of clobbering the winner. Without this,
 * `cachedSerializedProjectGraphPromise` is last-kickoff-wins and can
 * return a graph built against a stale plugin set
 * (see spread.test.ts "middle plugin" flake).
 */
function kickOffRecompute(): Promise<SerializedProjectGraph> {
  // The cached pointer is about to hold an unsettled promise, so whatever the
  // previous state described is no longer what the cache serves.
  servedGraphState = null;
  const recomputation = { fileChangeVersion: fileChangeCounter };
  inFlightRecomputation = recomputation;
  const recompute = async (): Promise<SerializedProjectGraph> => {
    // Resolve failures as error results. The file watcher can start a rebuild
    // without a reader to handle a rejected promise.
    try {
      // Single read shared with getPluginsSeparated below. This collapses
      // what would otherwise be two independent nx.json reads (our snap +
      // the plugin loader's) into one, so the snap hash and the plugin
      // set the compute uses always reflect the same disk state.
      const nxJson = readNxJson(workspaceRoot);
      const myPluginsHash = hashObject(nxJson.plugins ?? []);

      const plugins = await getPluginsSeparated(nxJson, workspaceRoot);

      // Plugin set we just loaded may already be stale vs disk.
      if (isStale(myPluginsHash)) return chainToSuccessor(myPromise);

      const result = await processFilesAndCreateAndSerializeProjectGraph(
        plugins,
        myPromise
      );

      // Compute may have run against plugins that are now stale.
      if (isStale(myPluginsHash)) return chainToSuccessor(myPromise);

      if (
        cachedSerializedProjectGraphPromise === myPromise &&
        result.projectGraph
      ) {
        if (result.projectFileMapCache) {
          currentProjectFileMapCache = result.projectFileMapCache;
        }
        // The graph identity ties the candidate's generation to exactly this
        // result; a chained result never matches (its computation's kickoff
        // replaced the cached pointer, failing the identity check above).
        if (servedGraphCandidate?.graph === result.projectGraph) {
          servedGraphState = servedGraphCandidate;
        }
        notifyProjectGraphRecomputationListeners(
          result.projectGraph,
          result.sourceMaps,
          result.error
        );
        persistProjectGraphToDisk(result);
      }
      return result;
    } catch (e) {
      return errorResult(coerceToError(e));
    } finally {
      if (inFlightRecomputation === recomputation) {
        inFlightRecomputation = null;
      }
    }
  };
  const myPromise = recompute();
  cachedSerializedProjectGraphPromise = myPromise;
  return myPromise;
}

function isStale(expectedHash: string): boolean {
  return readNxJsonPluginsHash() !== expectedHash;
}

function chainToSuccessor(
  myPromise: Promise<SerializedProjectGraph>
): Promise<SerializedProjectGraph> {
  serverLogger.log(
    'Discarding stale recompute result (nx.json plugins changed mid-compute).'
  );
  return successorOf(myPromise);
}

// Kicks a successor unless a newer computation holds the cache: a cleared
// cache leaves nothing to chain to, and our own promise would await itself.
function successorOf(
  myPromise: Promise<SerializedProjectGraph>
): Promise<SerializedProjectGraph> {
  if (
    !cachedSerializedProjectGraphPromise ||
    cachedSerializedProjectGraphPromise === myPromise
  ) {
    return kickOffRecompute();
  }
  return cachedSerializedProjectGraphPromise;
}

function readNxJsonPluginsHash(): string {
  return hashObject(readNxJson(workspaceRoot).plugins ?? []);
}

/** A graph revision the Rust daemon built and sent its JS host. */
export interface DaemonGraphRevision {
  revision: number | null;
  projectGraph: ProjectGraph | null;
  sourceMaps: ConfigurationSourceMaps | null;
  configurationErrors: NativeConfigurationError[];
  errors: NativeProjectGraphError[];
  failure: string | null;
}

/**
 * Whether the Rust daemon builds the graph and sends it here. Its JS host then
 * serves only the graph's JS readers, such as sync generators.
 */
export function graphFromDaemon(): boolean {
  return daemonBuildsGraph;
}

let daemonBuildsGraph = false;

let invalidateDaemonGraph: (() => void) | undefined;

/** How the JS host asks its daemon to rebuild the graph it builds. */
export function onInvalidateDaemonGraph(invalidate: () => void): void {
  invalidateDaemonGraph = invalidate;
}

/** Set once, when the JS host starts, from what its daemon passed it. */
export function setGraphFromDaemon(value: boolean): void {
  daemonBuildsGraph = value;
}

let daemonGraph: Promise<SerializedProjectGraph> | undefined;
let daemonGraphArrived:
  | ((result: Promise<SerializedProjectGraph>) => void)
  | undefined;
const firstDaemonGraph = new Promise<Promise<SerializedProjectGraph>>(
  (resolve) => (daemonGraphArrived = resolve)
);

/**
 * Takes a revision the daemon sent. It is recorded before anything else runs,
 * so a request the daemon forwards right after it reads this revision.
 */
export function receiveDaemonGraph(revision: DaemonGraphRevision): void {
  const result = daemonGraphResult(revision);
  daemonGraph = result;
  daemonGraphArrived?.(result);
  daemonGraphArrived = undefined;
  result
    .then((served) => {
      if (daemonGraph !== result || !served.projectGraph) return;
      for (const listener of projectGraphRecomputationListeners) {
        listener(served.projectGraph, served.sourceMaps, null);
      }
    })
    .catch((e) =>
      serverLogger.log('Could not read the graph the daemon sent:', e)
    );
}

/** The error the daemon replies with for the graph it last sent. */
export async function daemonGraphError(): Promise<unknown> {
  const { error } = await (daemonGraph ?? (await firstDaemonGraph));
  if (!error) {
    throw new Error('The project graph the daemon sent has no error');
  }
  return createSerializableError(error);
}

async function daemonGraphResult(
  revision: DaemonGraphRevision
): Promise<SerializedProjectGraph> {
  if (revision.failure !== null) {
    return errorResult(new Error(revision.failure));
  }
  // A revision that did not fail carries both.
  const projectGraph = revision.projectGraph!;
  const sourceMaps = revision.sourceMaps!;
  currentProjectGraph = projectGraph;
  currentSourceMaps = sourceMaps;
  if (revision.configurationErrors.length || revision.errors.length) {
    return errorResult(
      new DaemonProjectGraphError(
        toProjectGraphErrors(
          revision.configurationErrors,
          revision.errors,
          projectGraph
        ),
        projectGraph,
        sourceMaps
      )
    );
  }
  // Task hashing and affected selection read the files through these.
  const rootMap = Object.fromEntries(
    Object.entries(projectGraph.nodes).map(([name, node]) => [
      node.data.root,
      name,
    ])
  );
  const { externalReferences: rustReferences } =
    await getNxWorkspaceFilesFromContext(workspaceRoot, rootMap);
  fileMapWithFiles = { fileMap: undefined, rustReferences };
  let serializedProjectGraph: string | undefined;
  let serializedSourceMaps: string | undefined;
  return {
    error: null,
    projectGraph,
    projectFileMapCache: null,
    get serializedProjectGraph() {
      return (serializedProjectGraph ??= JSON.stringify(projectGraph));
    },
    get serializedSourceMaps() {
      return (serializedSourceMaps ??= JSON.stringify(sourceMaps));
    },
    sourceMaps,
    rustReferences: rustReferences ?? null,
  };
}

export async function getCachedSerializedProjectGraphPromise(
  socket?: Socket
): Promise<SerializedProjectGraph> {
  if (graphFromDaemon()) {
    return daemonGraph ?? (await firstDaemonGraph);
  }
  // Subscribe the requesting client to the graph-construction topic
  // for the duration of the await, so in-flight progress/log messages
  // — including those produced by a recomputation that was already
  // started before this caller arrived — are broadcast to them.
  if (socket) {
    subscribeClientToTopic(socket, ProgressTopics.GraphConstruction);
  }
  let graphPromise = cachedSerializedProjectGraphPromise;
  try {
    if (usesNativeProjectGraphEngine()) {
      await flushPendingWorkspaceChanges();
      await resetInternalStateIfNxDepsMissing();
      // Per request: a retry on failure would never end.
      retryNativeProjectGraph();
      const served = await serveEngineGraph();
      if (!served.error || !leaveEngine(served.error)) {
        return served;
      }
    }

    // Drain anything the native watcher has buffered before deciding
    // whether the cached graph is fresh. Without this, a file change
    // that already arrived in the watcher's accumulator but hasn't
    // flushed past IDLE_WINDOW yet would be invisible to the staleness
    // check below — the daemon would return a stale graph.
    await flushPendingWorkspaceChanges();

    await resetInternalStateIfNxDepsMissing();

    // Let any TSFN-queued watcher callbacks run before we read collected*,
    // or we'd serve a stale graph. libuv delivers them when it polls, and the
    // first setImmediate can run before the next poll, so wait for a second.
    // Placed right before the read so no microtask gap separates them.
    await new Promise(setImmediate);
    await new Promise(setImmediate);

    // The queue can hold evidence against the settled cached graph itself: a
    // tracked dotenv edit only the raw-event stream has delivered yet queues
    // without invalidating, and the file-change stream's recomputation may lag
    // this request. Classified against the exact graph the cache serves; an
    // in-flight computation needs no check here because its own pre-serve
    // replay consumes the queue. Content hashes are dropped before the
    // successor can read, as in the error retry: one recorded when the edit
    // was classified could suppress a revert landing mid-read. Fails toward
    // recomputing, since a stale graph on a dotenv edit is the bug this
    // prevents.
    try {
      if (
        servedGraphState &&
        hasRelevantPendingDotEnvEvidence(
          servedGraphState.graph,
          servedGraphState.generation
        )
      ) {
        clearDotEnvFileHashes();
        invalidateGraphCache();
      }
    } catch (e) {
      serverLogger.log(
        `Failed to check pending dotenv changes against the cached graph; recomputing to be safe: ${
          e instanceof Error ? e.message : e
        }`
      );
      clearDotEnvFileHashes();
      invalidateGraphCache();
    }

    // The queue can still contain edits the in-progress rebuild already covers.
    const needsRecompute =
      !cachedSerializedProjectGraphPromise ||
      (inFlightRecomputation?.fileChangeVersion !== fileChangeCounter &&
        (collectedUpdatedFiles.size > 0 || collectedDeletedFiles.size > 0));
    if (needsRecompute) {
      serverLogger.log(
        cachedSerializedProjectGraphPromise
          ? `Recomputing project graph because of ${collectedUpdatedFiles.size} updated and ${collectedDeletedFiles.size} deleted files.`
          : 'No in-memory cached project graph found. Recomputing it...'
      );
      kickOffRecompute();
    } else if (inFlightRecomputation) {
      serverLogger.log(
        'Waiting for the in-progress project graph recomputation.'
      );
    } else {
      serverLogger.log(
        'Reusing in-memory cached project graph because no files changed.'
      );
    }

    graphPromise = cachedSerializedProjectGraphPromise;
    if (!graphPromise) {
      throw new Error('No project graph computation is in flight');
    }
    let result = await graphPromise;
    // A replaced rebuild can fail before checking whether it is stale.
    // Follow its replacement to get the newer result.
    while (
      result.error &&
      cachedSerializedProjectGraphPromise &&
      cachedSerializedProjectGraphPromise !== graphPromise
    ) {
      graphPromise = cachedSerializedProjectGraphPromise;
      result = await graphPromise;
    }

    // A non-daemon process can overwrite the disk cache while the daemon
    // still holds a valid graph.
    if (
      !needsRecompute &&
      result.projectGraph &&
      result.projectFileMapCache &&
      result.sourceMaps
    ) {
      if (result.nativeOutput) {
        if (isCacheStale()) {
          persistNativeGraph(result.nativeOutput, result.projectFileMapCache);
        }
      } else {
        writeCacheIfStale(
          result.projectFileMapCache,
          result.projectGraph,
          result.sourceMaps,
          extractErrors(result.error)
        );
      }
    }

    const errors = extractErrors(result.error);

    if (errors?.length) {
      cachedSerializedProjectGraphPromise = null;
    }

    return result;
  } catch (e) {
    // Let the next reader retry a transient failure without dropping a newer
    // rebuild that started while this reader was waiting.
    if (cachedSerializedProjectGraphPromise === graphPromise) {
      cachedSerializedProjectGraphPromise = null;
    }
    return {
      error: coerceToError(e),
      serializedProjectGraph: null,
      serializedSourceMaps: null,
      sourceMaps: null,
      projectGraph: null,
      projectFileMapCache: null,
      rustReferences: null,
    };
  } finally {
    if (socket) {
      unsubscribeClientFromTopic(socket, ProgressTopics.GraphConstruction);
    }
  }
}

const SUMMARY_CAP = 10;

function summarize(files: string[]): string {
  if (files.length === 0) return '(none)';
  const listed = files.slice(0, SUMMARY_CAP).map((f) => `  - ${f}`);
  if (files.length > SUMMARY_CAP) {
    listed.push(`  ... and ${files.length - SUMMARY_CAP} more`);
  }
  return listed.join('\n');
}

/**
 * Takes in changes the workspace context handed out and schedules the
 * recomputation.
 */
export function routeAppliedChanges(batch: ChangeBatch): void {
  if (!isEmptyBatch(batch)) {
    if (changedPaths(batch).includes('nx.json')) {
      noteCacheDirectoryMayHaveMoved();
    }
    serverLogger.watcherLog(
      `File changes detected (seq ${batch.seq}):\n` +
        `Created:\n${summarize(fileNames(batch.createdFiles))}\n` +
        `Updated:\n${summarize(fileNames(batch.updatedFiles))}\n` +
        `Deleted:\n${summarize(batch.deletedFiles)}`
    );
  }
  scheduleAppliedChanges(batch);
}

/**
 * Applies everything the file-change stream has seen and routes what changed.
 * Call before serving a cached project graph, so a change the watcher already
 * saw is never missed.
 */
export async function flushPendingWorkspaceChanges() {
  if (!isWatchingWorkspaceContext()) return;
  const batch = settleWorkspaceContext(workspaceRoot);
  // An empty settle must not reach the routing: it would schedule the first
  // graph computation here rather than where the request handler reports it.
  if (isEmptyBatch(batch)) {
    return;
  }
  routeAppliedChanges(batch);
}

/**
 * Applies changes a caller learned of on its own to the workspace context,
 * then schedules the recomputation as for a batch the context applied.
 *
 * The caller is a sync generator, whose writes the watch would report anyway;
 * this makes them visible before the generator returns rather than by the next
 * settle. Whether that guarantee is still needed is NXC-4996.
 */
export function scheduleProjectGraphRecomputation(
  createdFiles: string[],
  updatedFiles: string[],
  deletedFiles: string[]
) {
  if (!createdFiles.length && !updatedFiles.length && !deletedFiles.length) {
    return;
  }
  // Hashed once here, not inside the recompute, so a stale retry does not see
  // "no change" after the first pass already updated the context.
  performance.mark('hash-reported-changes-start');
  const batch = updateFilesInContext(
    workspaceRoot,
    [...createdFiles, ...updatedFiles],
    deletedFiles
  );
  performance.mark('hash-reported-changes-end');
  performance.measure(
    'hash reported file changes',
    'hash-reported-changes-start',
    'hash-reported-changes-end'
  );
  // A watching context hands every applied change out once, from one place.
  if (isWatchingWorkspaceContext()) {
    routeAppliedChanges(takeAppliedWorkspaceChanges(workspaceRoot));
  } else if (batch) {
    routeAppliedChanges(batch);
  } else {
    throw new Error('The workspace context is not available');
  }
}

/**
 * Schedules a recomputation for changes the workspace context has applied:
 * no-op rewrites are already dropped, deleted directories expanded, and every
 * created or updated file carries its hash.
 */
function scheduleAppliedChanges(batch: ChangeBatch) {
  if (isEmptyBatch(batch)) {
    scheduleInitialProjectGraphComputation();
    return;
  }

  const { createdFiles, updatedFiles, deletedFiles } = batch;
  const createdFileNames = fileNames(createdFiles);
  const updatedFileNames = fileNames(updatedFiles);
  notifyFileChangeListeners({
    createdFiles: createdFileNames,
    updatedFiles: updatedFileNames,
    deletedFiles,
  });
  notifyFileWatcherSockets(createdFileNames, updatedFileNames, deletedFiles);

  // The engine rebuilds on its own when the workspace context's files change.
  if (usesNativeProjectGraphEngine()) return;

  ++fileChangeCounter;
  for (const { file, hash } of [...createdFiles, ...updatedFiles]) {
    collectedDeletedFiles.delete(file);
    collectedUpdatedFiles.set(file, { version: fileChangeCounter, hash });
  }
  for (const file of deletedFiles) {
    collectedUpdatedFiles.delete(file);
    collectedDeletedFiles.set(file, fileChangeCounter);
  }
  // Mark older builds stale before the new rebuild waits for plugins.
  ++recomputationGeneration;
  kickOffRecompute();
}

/** Computes the first project graph, unless one is already on its way. */
export function scheduleInitialProjectGraphComputation() {
  if (usesNativeProjectGraphEngine()) {
    void serveEngineGraph();
  } else if (!cachedSerializedProjectGraphPromise) {
    kickOffRecompute();
  }
}

export function registerProjectGraphRecomputationListener(
  listener: (
    projectGraph: ProjectGraph,
    sourceMaps: ConfigurationSourceMaps | null,
    error: Error | null
  ) => void
) {
  projectGraphRecomputationListeners.add(listener);
}

function computeWorkspaceConfigHash(
  projectsConfigurations: Record<string, ProjectConfiguration>
) {
  const projectConfigurationStrings = Object.entries(projectsConfigurations)
    .sort(([projectNameA], [projectNameB]) =>
      projectNameA.localeCompare(projectNameB)
    )
    .map(
      ([projectName, projectConfig]) =>
        `${projectName}:${JSON.stringify(projectConfig)}`
    );
  return hashArray(projectConfigurationStrings);
}

type FileMapUpdate = {
  fileMap: NonNullable<typeof fileMapWithFiles>;
  configHash: string;
};

async function processCollectedUpdatedAndDeletedFiles(
  { projects, projectRootMap }: ConfigurationResult,
  updatedFileHashes: Record<string, string>,
  deletedFiles: string[]
): Promise<FileMapUpdate> {
  const retrieve = () => retrieveWorkspaceFiles(workspaceRoot, projectRootMap);
  try {
    const configHash = computeWorkspaceConfigHash(projects);

    // Config changed → can't incrementally update; refetch the file map
    // from disk. Returning instead of mutating module state lets the caller
    // gate the commit on its staleness check, so a slower stale compute
    // can't clobber a faster newer one's already-committed state.
    if (configHash !== storedWorkspaceConfigHash) {
      return { fileMap: await retrieve(), configHash };
    }

    // Config unchanged → patch the existing file map in place.
    if (fileMapWithFiles) {
      const { rustReferences } = fileMapWithFiles;
      if (!rustReferences) {
        throw new Error('The stored file map has no workspace file references');
      }
      return {
        fileMap: updateFileMap(
          projects,
          rustReferences,
          updatedFileHashes,
          deletedFiles
        ),
        configHash,
      };
    }

    // No prior map (first compute on this daemon).
    return { fileMap: await retrieve(), configHash };
  } catch (e) {
    // this is expected
    // for instance, project.json can be incorrect or a file we are trying to has
    // has been deleted
    // we are resetting internal state to start from scratch next time a file changes
    // given the user the opportunity to fix the error
    // if Nx requests the project graph prior to the error being fixed,
    // the error will be propagated
    serverLogger.log(
      `Error detected when recomputing project file map: ${
        e instanceof Error ? e.message : e
      }`
    );
    resetInternalState();
    throw e;
  }
}

/**
 * Discards the cached graph when a graph input outside the file watcher's view
 * (e.g. the daemon env) changes. Clearing the cached promise makes the next
 * request trigger a fresh computation; the generation bump marks any in-flight
 * compute stale so it chains to that successor instead of committing, because
 * a compute passing its chainToLatest checks would serve a graph built under
 * the old input to whoever already awaits it.
 */
export function invalidateGraphCache() {
  // We intentionally do NOT call getCachedSerializedProjectGraphPromise() here
  // because assigning its return Promise to the module-level variable causes a
  // deadlock: the async function resumes, sees the variable is non-null (pointing
  // at its own Promise), takes the "reuse" branch, and awaits itself forever.
  cachedSerializedProjectGraphPromise = null;
  ++recomputationGeneration;
  servedGraphState = null;
  invalidateNativeProjectGraph();
  invalidateDaemonGraph?.();
}

/**
 * The current recomputation generation, stamped on queued dotenv events so
 * the pre-serve drain can prove whether a computation started before an
 * event arrived.
 */
export function getRecomputationGeneration(): number {
  return recomputationGeneration;
}

async function processFilesAndCreateAndSerializeProjectGraph(
  separatedPlugins: SeparatedPlugins,
  myPromise: Promise<SerializedProjectGraph>
): Promise<SerializedProjectGraph> {
  const plugins = [
    ...separatedPlugins.specifiedPlugins,
    ...separatedPlugins.defaultPlugins,
  ];
  const myGeneration = ++recomputationGeneration;
  // A hash recorded before this claim can describe bytes this computation
  // never reads (a callback classified between a forced invalidation and this
  // claim records one no handler-side clear has seen), and retained it could
  // suppress a coalesced revert landing mid-read. Bounding every hash to the
  // window since the last claim closes that for any successor, however it was
  // forced. A callback landing after this claim re-records and re-queues, and
  // its stamp then marks this computation stale at the drain.
  clearDotEnvFileHashes();

  // The generation moved past ours. Returning the cached promise lets the
  // async unwrap chain our caller onto a newer compute's result; pass
  // notifyAbort=true when the graph-phase counters still need balancing.
  const chainToLatest = (notifyAbort: boolean) => {
    if (myGeneration === recomputationGeneration) return null;
    if (notifyAbort) notifyPluginsGraphAborted(plugins);
    return successorOf(myPromise);
  };

  try {
    const updatedFilesSnapshot = new Map(collectedUpdatedFiles);
    const deletedFilesSnapshot = new Map(collectedDeletedFiles);
    const updatedFiles = [...updatedFilesSnapshot.keys()];
    const deletedFiles = [...deletedFilesSnapshot.keys()];
    // Hashes were already computed (and the workspace context updated) in
    // scheduleProjectGraphRecomputation, which also dropped no-op rewrites.
    // Reuse them so the context isn't re-hashed on every (possibly stale)
    // recompute attempt.
    const updatedFileHashes: Record<string, string> = {};
    for (const [f, { hash }] of updatedFilesSnapshot) {
      updatedFileHashes[f] = hash;
    }
    serverLogger.requestLog(
      `Updated workspace context based on watched changes, recomputing project graph...`
    );
    serverLogger.requestLog(updatedFiles);
    serverLogger.requestLog(deletedFiles);
    const nxJson = readNxJson(workspaceRoot);
    global.NX_GRAPH_CREATION = true;

    // An error result is never cached, notified, or persisted, so a queued
    // dotenv edit that may already have fixed the failing input earns one
    // retry instead of surfacing the error. The peek consumes nothing (a
    // successful successor's drain classifies the entries against a real
    // graph, which these branches may lack: `g.projectGraph` can be null
    // here) and a persistent error retries once, because the successor
    // claims a generation above every recorded stamp. Content hashes are
    // dropped, though: one recorded during this failed computation could
    // suppress a callback landing while the successor reads. The catch at
    // the end of this function stays excluded: a throw there can predate
    // projectConfigurationsResult and the plugin hooks' balancing, and the
    // next request recomputes at a fresh generation anyway.
    const retryForPendingDotEnv = () => {
      if (!hasPendingDotEnvEvidence(myGeneration)) return null;
      clearDotEnvFileHashes();
      invalidateGraphCache();
      return chainToLatest(false);
    };

    const fail = (
      errors: ProjectGraphErrorTypes[],
      graph: ProjectGraph | null,
      sourceMaps: ConfigurationSourceMaps
    ) =>
      retryForPendingDotEnv() ??
      errorResult(new DaemonProjectGraphError(errors, graph, sourceMaps));

    const serve = (g: SerializedProjectGraph & { error: null }) => {
      // Replay the dotenv events no committed root could classify on arrival
      // against the graph about to be served. Runs after the last staleness
      // gate so a stale compute leaves the queue for its successor, and only
      // on the success path: an error result is never notified or persisted.
      // Queue evidence is decisive here even for files the file-change stream
      // covers: the two streams deliver independently, so tracking alone does
      // not prove that watcher's recomputation was already scheduled.
      let staleDotEnv: boolean;
      try {
        const pending = drainPendingDotEnvEvents(g.projectGraph, myGeneration);
        staleDotEnv = pending.overflowed || pending.invalidating.length > 0;
      } catch (e) {
        serverLogger.log(
          `Failed to re-check pending dotenv changes; recomputing to be safe: ${
            e instanceof Error ? e.message : e
          }`
        );
        staleDotEnv = true;
      }
      if (staleDotEnv) {
        // This graph read the file before the queued edit landed. The bump plus
        // chain hands every awaiting caller the successor's result and keeps
        // this one from being notified or persisted.
        invalidateGraphCache();
        return successorOf(myPromise);
      }
      servedGraphCandidate = {
        graph: g.projectGraph,
        generation: myGeneration,
      };
      return g;
    };

    // Drain only after committing — a stale compute that returns at a
    // staleness check must leave its snapshot in `collected*` so the newer
    // compute still sees those files. Match version-stamps so a file
    // modified mid-flight (higher version) stays queued for reprocessing.
    const drainProcessedChanges = () => {
      for (const [f, { version }] of updatedFilesSnapshot) {
        if (collectedUpdatedFiles.get(f)?.version === version) {
          collectedUpdatedFiles.delete(f);
        }
      }
      for (const [f, version] of deletedFilesSnapshot) {
        if (collectedDeletedFiles.get(f) === version) {
          collectedDeletedFiles.delete(f);
        }
      }
    };

    let projectConfigurationsResult: ConfigurationResult;
    let projectConfigurationsError: ProjectConfigurationsError | undefined;

    try {
      projectConfigurationsResult = await retrieveProjectConfigurations(
        separatedPlugins,
        workspaceRoot,
        nxJson
      );
    } catch (e) {
      if (e instanceof ProjectConfigurationsError) {
        projectConfigurationsResult = e.partialProjectConfigurationsResult;
        projectConfigurationsError = e;
      } else {
        throw e;
      }
    }

    const stalePostCreateNodes = chainToLatest(true);
    if (stalePostCreateNodes) return stalePostCreateNodes;

    const fileMapUpdate = await processCollectedUpdatedAndDeletedFiles(
      projectConfigurationsResult,
      updatedFileHashes,
      deletedFiles
    );

    const stalePreCreateDependencies = chainToLatest(true);
    if (stalePreCreateDependencies) return stalePreCreateDependencies;

    // Latest writer commits to module state. Stale computes returned via
    // chainToLatest above without touching `fileMapWithFiles`, so they
    // can't clobber a newer compute's write.
    fileMapWithFiles = fileMapUpdate.fileMap;
    storedWorkspaceConfigHash = fileMapUpdate.configHash;
    drainProcessedChanges();

    const g = await createAndSerializeProjectGraph(projectConfigurationsResult);

    delete global.NX_GRAPH_CREATION;

    // createDependencies/createMetadata already ran via wrapped hooks, so
    // graph-phase counters are balanced — no notifyAbort needed.
    const stalePostBuild = chainToLatest(false);
    if (stalePostBuild) return stalePostBuild;

    const errors = [...(projectConfigurationsError?.errors ?? [])];
    const aggregate =
      g.error && isAggregateProjectGraphError(g.error) && g.error.errors?.length
        ? g.error
        : null;

    if (g.error && !aggregate) {
      return retryForPendingDotEnv() ?? errorResult(g.error);
    }
    if (aggregate) errors.push(...aggregate.errors);
    if (errors.length > 0) {
      return fail(
        errors,
        g.projectGraph,
        projectConfigurationsResult.sourceMaps
      );
    }
    return serve(g as SerializedProjectGraph & { error: null });
  } catch (err) {
    return errorResult(coerceToError(err));
  }
}

/** What the engine's latest revision served, committed once per revision. */
let engineServed:
  | { revision: number; result: SerializedProjectGraph }
  | undefined;

/**
 * The latest revision found to predate a dotenv edit. Its queue is drained
 * once, so other serves of the revision learn of the edit from here.
 */
let staleEngineRevision = 0;

function onEngineStatus({ status, generation, error }: ProjectGraphStatus) {
  serverLogger.watcherLog(
    `Project graph ${status} (generation ${generation})${
      error ? `: ${error}` : ''
    }`
  );
  // A serve still waiting on the engine is handed this revision already.
  if (status === 'updated' && !engineServing?.waiting) {
    void serveEngineGraph();
  }
}

/**
 * A serve in flight, shared by callers that want the same generation.
 * `waiting` holds until the engine hands it a revision.
 */
interface EngineServing {
  generation: number;
  promise: Promise<SerializedProjectGraph>;
  waiting: boolean;
}

let engineServing: EngineServing | undefined;

/**
 * Serves the workspace context's graph for the files as of now, committing
 * each newer revision once: the daemon's state, its listeners, and the cache.
 */
async function serveEngineGraph(): Promise<SerializedProjectGraph> {
  const context = await watchProjectGraphWithEngine(nxFileMap, onEngineStatus);
  const generation = context.projectGraphGeneration();
  if (engineServing?.generation !== generation) {
    const serving: EngineServing = {
      generation,
      waiting: true,
      promise: undefined as unknown as Promise<SerializedProjectGraph>,
    };
    serving.promise = serveEngineRevision(context, serving).finally(() => {
      if (engineServing === serving) engineServing = undefined;
    });
    engineServing = serving;
  }
  return engineServing.promise;
}

/**
 * Hands the graph to the TS recompute when the engine's `error` means its
 * plugins run in process, dropping what the engine served.
 */
function leaveEngine(error: Error): boolean {
  if (!leavesEngineForTs(error)) {
    return false;
  }
  engineServed = undefined;
  engineServing = undefined;
  staleEngineRevision = 0;
  fileMapWithFiles = undefined;
  currentProjectFileMapCache = undefined;
  currentProjectGraph = undefined;
  currentSourceMaps = undefined;
  return true;
}

async function serveEngineRevision(
  context: WorkspaceContext,
  serving: EngineServing
): Promise<SerializedProjectGraph> {
  const generation = resetGeneration;
  const serveAgain = () => {
    // Joining the serve this call belongs to would wait on itself.
    if (engineServing === serving) engineServing = undefined;
    return serveEngineGraph();
  };
  try {
    const { revision, build } = await currentProjectGraphFromEngine(
      context,
      engineServed?.revision
    );
    // A reset replaced the engine, whose revisions start over.
    if (generation !== resetGeneration) return serveAgain();
    serving.waiting = false;
    if (!build) {
      // A reset can drop the served revision while this call waits.
      return engineServed?.revision === revision
        ? engineServed.result
        : serveEngineRevision(context, serving);
    }
    if (engineServed && engineServed.revision >= revision) {
      return engineServed.revision === revision
        ? engineServed.result
        : serializeEngineBuild(build);
    }
    const result = serializeEngineBuild(build);
    if (revision <= staleEngineRevision) return serveAgain();
    if (!result.error && takeUnreadDotEnvEdit(build.projectGraph)) {
      staleEngineRevision = revision;
      invalidateNativeProjectGraph();
      return serveAgain();
    }
    engineServed = { revision, result };
    fileMapWithFiles = {
      fileMap: undefined,
      rustReferences: build.rustReferences,
    };
    currentProjectGraph = build.projectGraph;
    currentSourceMaps = build.sourceMaps;
    if (result.projectGraph) {
      currentProjectFileMapCache = result.projectFileMapCache ?? undefined;
      notifyProjectGraphRecomputationListeners(
        result.projectGraph,
        result.sourceMaps,
        null
      );
      persistProjectGraphToDisk(result);
    }
    return result;
  } catch (e) {
    // A reset disposes the engine under the callers waiting on it.
    if (generation !== resetGeneration) return serveAgain();
    return errorResult(coerceToError(e));
  }
}

/**
 * Drains the queued dotenv edits, and returns whether `projectGraph` may have
 * been built without one: an edit no earlier graph had a project root for, or
 * one to a tracked file. The engine takes no recomputation generation, so any
 * queued edit counts, at the cost of one more build when the graph did read it.
 */
function takeUnreadDotEnvEdit(projectGraph: ProjectGraph): boolean {
  const { invalidating, overflowed } = drainPendingDotEnvEvents(
    projectGraph,
    0
  );
  return overflowed || invalidating.length > 0;
}

function serializeEngineBuild(build: NativeGraphBuild): SerializedProjectGraph {
  if (build.errors.length > 0) {
    return errorResult(
      new DaemonProjectGraphError(
        build.errors,
        build.projectGraph,
        build.sourceMaps
      )
    );
  }
  // Only a JSON client reads the serialized graph.
  let serialized: ReturnType<typeof serializeNativeGraph> | undefined;
  const json = () => (serialized ??= serializeNativeGraph(build.output));
  return {
    error: null,
    projectGraph: build.projectGraph,
    projectFileMapCache: build.projectFileMapCache!,
    get serializedProjectGraph() {
      return json().projectGraph;
    },
    get serializedSourceMaps() {
      return json().sourceMaps;
    },
    sourceMaps: build.sourceMaps,
    rustReferences: build.rustReferences,
    nativeOutput: build.output,
  };
}

function errorResult(error: Error): SerializedProjectGraph {
  return {
    error,
    projectGraph: null,
    projectFileMapCache: null,
    rustReferences: null,
    serializedProjectGraph: null,
    serializedSourceMaps: null,
    sourceMaps: null,
  };
}

function extractErrors(error: SerializedProjectGraph['error']) {
  if (!error) return [];
  return error instanceof DaemonProjectGraphError ? error.errors : [error];
}

function persistProjectGraphToDisk(result: SerializedProjectGraph) {
  if (
    !result.projectGraph ||
    !result.projectFileMapCache ||
    !result.sourceMaps
  ) {
    return;
  }
  if (result.nativeOutput) {
    persistNativeGraph(result.nativeOutput, result.projectFileMapCache);
    return;
  }
  writeCache(
    result.projectFileMapCache,
    result.projectGraph,
    result.sourceMaps,
    extractErrors(result.error),
    Date.now()
  );
  cacheHasBeenPersisted = true;
}

// Rust writes off the JS thread; chained so an older graph never lands last,
// and dropped when a reset comes between queueing and writing.
let nativePersist: Promise<void> = Promise.resolve();
let nativePersistGeneration = 0;

function persistNativeGraph(output: NativeGraphOutput, cache: AnyFileMapCache) {
  const generation = nativePersistGeneration;
  nativePersist = nativePersist.then(async () => {
    if (generation !== nativePersistGeneration) return;
    await writeNativeCache(output, cache as NativeFileMapCache, Date.now());
    if (generation === nativePersistGeneration) cacheHasBeenPersisted = true;
  });
}

function copyFileData<T extends FileData>(d: T[]) {
  return d.map((t) => ({ ...t }));
}

function copyFileMap(m: FileMap) {
  const c: FileMap = {
    nonProjectFiles: copyFileData(m.nonProjectFiles),
    projectFileMap: {},
  };
  for (let p of Object.keys(m.projectFileMap)) {
    c.projectFileMap[p] = copyFileData(m.projectFileMap[p]);
  }
  return c;
}

async function createAndSerializeProjectGraph({
  projects,
  externalNodes,
  sourceMaps,
}: ConfigurationResult): Promise<SerializedProjectGraph> {
  try {
    performance.mark('create-project-graph-start');
    if (!fileMapWithFiles?.fileMap) {
      throw new Error('The workspace file map has not been computed');
    }
    const rustReferences = fileMapWithFiles.rustReferences;
    const previousCache = currentProjectFileMapCache;
    const { projectGraph, projectFileMapCache } =
      await buildProjectGraphUsingFileMap(
        projects,
        externalNodes,
        copyFileMap(fileMapWithFiles.fileMap),
        rustReferences,
        previousCache && !isNativeFileMapCache(previousCache)
          ? previousCache
          : readFileMapCache(),
        await getPlugins(readNxJson(workspaceRoot)),
        sourceMaps
      );

    currentProjectGraph = projectGraph;
    currentSourceMaps = sourceMaps;

    performance.mark('create-project-graph-end');
    performance.measure(
      'total execution time for createProjectGraph()',
      'create-project-graph-start',
      'create-project-graph-end'
    );

    performance.mark('json-stringify-start');
    const serializedProjectGraph = JSON.stringify(projectGraph);
    const serializedSourceMaps = JSON.stringify(sourceMaps);
    performance.mark('json-stringify-end');
    performance.measure(
      'serialize graph',
      'json-stringify-start',
      'json-stringify-end'
    );

    return {
      error: null,
      projectGraph,
      projectFileMapCache,
      serializedProjectGraph,
      serializedSourceMaps,
      sourceMaps,
      rustReferences: rustReferences ?? null,
    };
  } catch (e) {
    serverLogger.log(
      `Error detected when creating a project graph: ${
        e instanceof Error ? e.message : e
      }`
    );
    return {
      error: coerceToError(e),
      projectGraph: null,
      projectFileMapCache: null,
      serializedProjectGraph: null,
      serializedSourceMaps: null,
      sourceMaps: null,
      rustReferences: null,
    };
  }
}

// Bumped by every reset, so a serve can tell its engine was replaced.
let resetGeneration = 0;

let cacheDirectoryMayHaveMoved = false;
// The cache folder the daemon's workspace context was built to skip.
let contextCacheDirectory = cacheDirectoryForWorkspace(workspaceRoot);

/** An input to the cache folder changed: nx.json or `NX_CACHE_DIRECTORY`. */
export function noteCacheDirectoryMayHaveMoved(): void {
  cacheDirectoryMayHaveMoved = true;
}

/**
 * Starts over when the cache folder moved, so the rebuilt workspace context
 * skips the new one. Run before a request, never inside the context's own
 * change callback, which a reset would tear down under it.
 */
export function resetIfCacheDirectoryMoved(): void {
  if (!cacheDirectoryMayHaveMoved) return;
  cacheDirectoryMayHaveMoved = false;
  if (cacheDirectoryForWorkspace(workspaceRoot) === contextCacheDirectory) {
    return;
  }
  serverLogger.log(
    'The cache directory moved; rebuilding the workspace context.'
  );
  resetInternalState();
}

async function resetInternalState() {
  nativePersistGeneration++;
  cachedSerializedProjectGraphPromise = undefined;
  // The context is replaced below, and its engine with it.
  disposeNativeProjectGraphEngine();
  resetGeneration++;
  engineServed = undefined;
  engineServing = undefined;
  staleEngineRevision = 0;
  servedGraphState = null;
  servedGraphCandidate = null;
  fileMapWithFiles = undefined;
  currentProjectFileMapCache = undefined;
  currentProjectGraph = undefined;
  currentSourceMaps = undefined;
  collectedUpdatedFiles.clear();
  collectedDeletedFiles.clear();
  cacheHasBeenPersisted = false;
  contextCacheDirectory = cacheDirectoryForWorkspace(workspaceRoot);
  resetWorkspaceContext();
}

async function resetInternalStateIfNxDepsMissing() {
  // Only meaningful AFTER we've persisted the cache at least once.
  // Before then, "file missing" is the expected state — an in-flight
  // first compute hasn't written yet, and resetting would tear down its
  // promise mid-await and force a redundant recompute.
  if (!cacheHasBeenPersisted) {
    return;
  }
  try {
    if (
      !fileExists(nxProjectGraph) &&
      (cachedSerializedProjectGraphPromise || engineServed)
    ) {
      await resetInternalState();
    }
  } catch {
    // A transient stat error shouldn't nuke state — the next request
    // will retry.
  }
}

function notifyPluginsGraphAborted(plugins: LoadedNxPlugin[]) {
  // At both abort sites, only createNodes has been called.
  // createDependencies and createMetadata are called later in
  // createAndSerializeProjectGraph, which hasn't run yet.
  for (const plugin of plugins) {
    plugin.notifyPhaseAborted?.('graph', 'createNodes');
  }
}

function notifyProjectGraphRecomputationListeners(
  projectGraph: ProjectGraph,
  sourceMaps: ConfigurationSourceMaps | null,
  error: Error | null
) {
  for (const listener of projectGraphRecomputationListeners) {
    listener(projectGraph, sourceMaps, error);
  }
  notifyProjectGraphListenerSockets(projectGraph, sourceMaps, error);
}
