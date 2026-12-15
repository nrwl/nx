import type {
  ChangeBatch,
  NxWorkspaceFilesExternals,
  PluginGlobs,
  TaskOutputs,
  WorkspaceContext,
  WorkspaceContextOptions,
} from '../native';
import { realpathSync } from 'fs';
import { performance } from 'perf_hooks';
import {
  cacheDirectoryForWorkspace,
  workspaceDataDirectoryForWorkspace,
} from './cache-directory';
import { isOnDaemon } from '../daemon/is-on-daemon';
import { daemonClient } from '../daemon/client';
import { handleImport } from './handle-import';

/** The shapes the native watch calls back with, taken from the binding. A
 * failure arrives as an Error with no batch or events, so both are nullable. */
export type WorkspaceChangesListener = Parameters<
  WorkspaceContext['onChanges']
>[0];
export type WatchEventsListener = Parameters<
  WorkspaceContext['onWatchEvents']
>[0];

let workspaceContext: WorkspaceContext | undefined;
let filesReady: Promise<void> | undefined;
// Survive a reset: the daemon tears its context down and lets the next read
// recreate it, and that context must watch and report like the one before.
let contextOptions: WorkspaceContextOptions | undefined;
let contextRoot: string | undefined;
let contextGeneration = 0;
const changeListeners = new Set<WorkspaceChangesListener>();
const eventListeners = new Set<WatchEventsListener>();

function createWorkspaceContext(
  workspaceRoot: string,
  options?: WorkspaceContextOptions
): WorkspaceContext {
  const { WorkspaceContext } =
    require('../native') as typeof import('../native');
  const workspaceDataDirectory =
    workspaceDataDirectoryForWorkspace(workspaceRoot);
  // Not the process-wide `cacheDir`, so a rebuilt context follows a moved cache.
  const cacheDirectory = cacheDirectoryForWorkspace(workspaceRoot);
  // A plugin worker is only asked for files after its host finished walking
  // and wrote the archive, so it loads that rather than walking again.
  return (global as any).NX_PLUGIN_WORKER
    ? WorkspaceContext.fromArchive(
        workspaceRoot,
        workspaceDataDirectory,
        cacheDirectory,
        options
      )
    : new WorkspaceContext(
        workspaceRoot,
        workspaceDataDirectory,
        cacheDirectory,
        options
      );
}

export function setupWorkspaceContext(
  workspaceRoot: string,
  options?: WorkspaceContextOptions
): WorkspaceContext {
  performance.mark('workspace-context');
  const context = createWorkspaceContext(workspaceRoot, options);
  workspaceContext = context;
  contextOptions = options;
  contextRoot = workspaceRoot;
  contextGeneration++;
  filesReady = undefined;
  if (options?.watch) {
    attachSubscribers();
  }
  performance.mark('workspace-context:end');
  performance.measure(
    'workspace context init',
    'workspace-context',
    'workspace-context:end'
  );
  return context;
}

export async function getNxWorkspaceFilesFromContext(
  workspaceRoot: string,
  projectRootMap: Record<string, string>,
  useDaemonProcess: boolean = true
) {
  if (!useDaemonProcess || isOnDaemon() || !daemonClient.enabled()) {
    const context = await ensureFilesReady(workspaceRoot);
    return context.getWorkspaceFiles(projectRootMap);
  }
  return daemonClient.getWorkspaceFiles(projectRootMap);
}

/**
 * The workspace files as Rust handles, without copying them into JS. Always
 * reads this process's context, since a daemon cannot send the handles.
 */
export async function getNxWorkspaceFileReferencesFromContext(
  workspaceRoot: string,
  projectRootMap: Record<string, string>
) {
  const context = await ensureFilesReady(workspaceRoot);
  return context.getWorkspaceFileReferences(projectRootMap);
}

/**
 * Sync method to get files matching globs from workspace context.
 * NOTE: This method will create the workspace context if it doesn't exist.
 * It should only be used within Nx internal in code paths that **must** be sync.
 * If used in an isolated plugin thread this will cause the workspace context
 * to be recreated which is slow.
 */
export function globWithWorkspaceContextSync(
  workspaceRoot: string,
  globs: string[],
  exclude?: string[]
) {
  return ensureContextAvailable(workspaceRoot).glob(globs, exclude);
}

export async function globWithWorkspaceContext(
  workspaceRoot: string,
  globs: string[],
  exclude?: string[]
) {
  if (workspaceRoot === '/virtual' || isOnDaemon() || !daemonClient.enabled()) {
    const context = await ensureFilesReady(workspaceRoot);
    return context.glob(globs, exclude);
  } else {
    return daemonClient.glob(globs, exclude);
  }
}

export async function multiGlobWithWorkspaceContext(
  workspaceRoot: string,
  globs: string[],
  exclude?: string[]
) {
  if (workspaceRoot === '/virtual' || isOnDaemon() || !daemonClient.enabled()) {
    const context = await ensureFilesReady(workspaceRoot);
    return context.multiGlob(globs, exclude);
  }
  return daemonClient.multiGlob(globs, exclude);
}

/** The files each plugin's createNodes pattern, include and exclude select. */
export async function globPluginFilesWithWorkspaceContext(
  workspaceRoot: string,
  plugins: PluginGlobs[]
): Promise<string[][]> {
  if (workspaceRoot === '/virtual' || isOnDaemon() || !daemonClient.enabled()) {
    const context = await ensureFilesReady(workspaceRoot);
    return context.globPluginFiles(plugins);
  }
  return daemonClient.globPluginFiles(plugins);
}

export async function hashWithWorkspaceContext(
  workspaceRoot: string,
  globs: string[],
  exclude?: string[]
) {
  if (isOnDaemon() || !daemonClient.enabled()) {
    const context = await ensureFilesReady(workspaceRoot);
    return context.hashFilesMatchingGlob(globs, exclude);
  }
  return daemonClient.hashGlob(globs, exclude);
}

export async function hashMultiGlobWithWorkspaceContext(
  workspaceRoot: string,
  globGroups: string[][]
) {
  if (isOnDaemon() || !daemonClient.enabled()) {
    const context = await ensureFilesReady(workspaceRoot);
    return context.hashFilesMatchingGlobs(globGroups);
  }
  return daemonClient.hashMultiGlob(globGroups);
}

export async function updateContextWithChangedFiles(
  workspaceRoot: string,
  createdFiles: string[],
  updatedFiles: string[],
  deletedFiles: string[]
) {
  if (!daemonClient.enabled()) {
    updateFilesInContext(
      workspaceRoot,
      [...createdFiles, ...updatedFiles],
      deletedFiles
    );
  } else if (isOnDaemon()) {
    // make sure to only import this when running on the daemon
    const { scheduleProjectGraphRecomputation } = await handleImport(
      '../daemon/server/project-graph-incremental-recomputation.js',
      __dirname
    );
    // update files for the incremental graph recomputation on the daemon
    scheduleProjectGraphRecomputation(createdFiles, updatedFiles, deletedFiles);
  } else {
    // daemon is enabled but we are not running on it, ask the daemon to update the context
    await daemonClient.updateWorkspaceContext(
      createdFiles,
      updatedFiles,
      deletedFiles
    );
  }
}

/**
 * The subset of `paths` the workspace file map holds: what the watch tracks,
 * with the ignore rules applied.
 */
export function trackedFilesInContext(
  workspaceRoot: string,
  paths: string[]
): string[] {
  ensureContextAvailable(workspaceRoot);
  return workspaceContext?.trackedFiles(paths) ?? [];
}

/** Remembers each task's outputs, as given or else as they are on disk now. */
export function recordOutputsInContext(
  workspaceRoot: string,
  entries: TaskOutputs[]
) {
  ensureContextAvailable(workspaceRoot);
  workspaceContext?.recordOutputs(entries);
}

/** Whether each task's outputs are still as last recorded for its hash. */
export function outputsUnchangedInContext(
  workspaceRoot: string,
  entries: TaskOutputs[]
): boolean[] {
  ensureContextAvailable(workspaceRoot);
  return (
    workspaceContext?.outputsUnchanged(entries) ?? entries.map(() => false)
  );
}

export function updateFilesInContext(
  workspaceRoot: string,
  updatedFiles: string[],
  deletedFiles: string[]
) {
  ensureContextAvailable(workspaceRoot);
  return workspaceContext?.incrementalUpdate(updatedFiles, deletedFiles);
}

export async function getAllFileDataInContext(workspaceRoot: string) {
  if (isOnDaemon() || !daemonClient.enabled()) {
    const context = await ensureFilesReady(workspaceRoot);
    return context.allFileData();
  }
  return daemonClient.getWorkspaceContextFileData();
}

/**
 * Listens for the changes a watching context applies: each change reaches the
 * listeners once, here or in `settleWorkspaceContext`, whichever takes it
 * first. Any number of listeners may listen. Returns a function that stops
 * this one.
 */
export function subscribeToWorkspaceChanges(
  workspaceRoot: string,
  listener: WorkspaceChangesListener
): () => void {
  changeListeners.add(listener);
  ensureContextAvailable(workspaceRoot);
  attachSubscribers();
  return () => changeListeners.delete(listener);
}

/**
 * Applies every change the watcher has delivered, waiting out the kernel hop,
 * and takes every change applied and not yet handed out. Empty when the
 * context is not watching.
 */
export function settleWorkspaceContext(workspaceRoot: string): ChangeBatch {
  return ensureContextAvailable(workspaceRoot).settle();
}

/**
 * Takes every change applied and not yet handed out, without waiting for the
 * watcher: for a caller that has just applied changes itself.
 */
export function takeAppliedWorkspaceChanges(
  workspaceRoot: string
): ChangeBatch {
  return ensureContextAvailable(workspaceRoot).takeAppliedChanges();
}

export function isWatchingWorkspaceContext(): boolean {
  return !!contextOptions?.watch;
}

/**
 * Listens for every event the context's watch delivers, including writes
 * under ignored directories and the `rescan` marker. A re-walk reports the
 * gitignored dotenv files it found changed here. Any number of listeners may
 * listen. Returns a function that stops this one.
 */
export function subscribeToWatchEvents(
  workspaceRoot: string,
  listener: WatchEventsListener
): () => void {
  eventListeners.add(listener);
  ensureContextAvailable(workspaceRoot);
  attachSubscribers();
  return () => eventListeners.delete(listener);
}

/** Whether a batch carries no change at all. */
export function isEmptyBatch(batch: ChangeBatch): boolean {
  return (
    batch.createdFiles.length === 0 &&
    batch.updatedFiles.length === 0 &&
    batch.deletedFiles.length === 0
  );
}

/**
 * The native context takes one subscriber per stream; it fans out here. A
 * delivery a replaced context had already queued does not reach listeners as
 * if it came from the current one.
 */
function attachSubscribers() {
  if (!workspaceContext || !contextOptions?.watch) return;
  const generation = contextGeneration;
  const current = () => generation === contextGeneration;
  workspaceContext.onChanges((err, batch) => {
    if (!current() || (!err && (!batch || isEmptyBatch(batch)))) return;
    for (const listener of changeListeners) listener(err, batch);
  });
  workspaceContext.onWatchEvents((err, events) => {
    if (!current()) return;
    for (const listener of eventListeners) listener(err, events);
  });
}

export function stopWatchingWorkspaceContext() {
  changeListeners.clear();
  eventListeners.clear();
  contextOptions = undefined;
  workspaceContext?.stopWatching();
}

export async function getFilesInDirectoryUsingContext(
  workspaceRoot: string,
  dir: string
) {
  if (isOnDaemon() || !daemonClient.enabled()) {
    const context = await ensureFilesReady(workspaceRoot);
    return context.getFilesInDirectory(dir);
  }
  return daemonClient.getFilesInDirectory(dir);
}

/** The files an `includeIgnored` fileset group matches on disk, skipping
 * the directories the context's index skips. */
export async function expandFilesInputUsingContext(
  workspaceRoot: string,
  globs: string[],
  projectRoots: string[]
): Promise<string[]> {
  if (isOnDaemon() || !daemonClient.enabled()) {
    const context = await ensureFilesReady(workspaceRoot);
    return context.expandFilesInput(globs, projectRoots);
  }
  return daemonClient.expandFilesInput(globs, projectRoots);
}

/**
 * `expandFilesInputUsingContext` in this process, without the daemon, for
 * callers that need the files synchronously. A root other than the shared
 * context's, such as its realpath, gets a one-off context rather than
 * replacing the shared one.
 */
export function expandFilesInputUsingContextSync(
  workspaceRoot: string,
  globs: string[],
  projectRoots?: string[]
): string[] {
  const context =
    workspaceContext &&
    isSamePath(workspaceContext.workspaceRoot, workspaceRoot)
      ? workspaceContext
      : createWorkspaceContext(workspaceRoot);
  return context.expandFilesInput(globs, projectRoots);
}

function isSamePath(a: string, b: string): boolean {
  if (a === b) return true;
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return false;
  }
}

export function updateProjectFiles(
  projectRootMappings: Record<string, string>,
  rustReferences: NxWorkspaceFilesExternals,
  updatedFiles: Record<string, string>,
  deletedFiles: string[]
) {
  return workspaceContext?.updateProjectFiles(
    projectRootMappings,
    rustReferences.projectFiles,
    rustReferences.globalFiles,
    updatedFiles,
    deletedFiles
  );
}

/** `updateProjectFiles` that leaves the files in Rust. */
export function updateProjectFileReferences(
  projectRootMappings: Record<string, string>,
  rustReferences: NxWorkspaceFilesExternals,
  updatedFiles: Record<string, string>,
  deletedFiles: string[]
) {
  return workspaceContext?.updateProjectFileReferences(
    projectRootMappings,
    rustReferences.projectFiles,
    rustReferences.globalFiles,
    updatedFiles,
    deletedFiles
  );
}

/**
 * Waits for the walk behind the context without holding the event loop. The
 * native readers block the calling thread until the files exist, so the async
 * entry points await this first; a plugin host is then never frozen while a
 * worker is connecting to it.
 */
async function ensureFilesReady(
  workspaceRoot: string
): Promise<WorkspaceContext> {
  const context = ensureContextAvailable(workspaceRoot);
  // A binding without `ready` (an older native build, a mocked one) reads
  // synchronously as before.
  filesReady ??= context.ready?.() ?? Promise.resolve();
  await filesReady;
  return ensureContextAvailable(workspaceRoot);
}

/**
 * Re-walks the host's files so the archive its plugin workers load includes
 * writes made since the last walk, such as a migration flushing to disk. The
 * walk is selective and shared through the files lock; one still running is
 * reused rather than repeated.
 */
export function refreshWorkspaceContext(workspaceRoot: string) {
  if (workspaceRoot === '/virtual' || isOnDaemon() || daemonClient.enabled()) {
    return;
  }
  if (workspaceContext?.workspaceRoot !== workspaceRoot) {
    setupWorkspaceContext(workspaceRoot);
    return;
  }
  workspaceContext.refresh();
  filesReady = undefined;
}

function ensureContextAvailable(workspaceRoot: string): WorkspaceContext {
  if (!workspaceContext || workspaceContext.workspaceRoot !== workspaceRoot) {
    return setupWorkspaceContext(workspaceRoot, contextOptions);
  }
  return workspaceContext;
}

export function resetWorkspaceContext() {
  workspaceContext?.stopWatching?.();
  workspaceContext = undefined;
  filesReady = undefined;
  // A watching context is the daemon's only watch; left for the next read to
  // re-create, output and dotenv events in between would be lost.
  if (contextOptions?.watch && contextRoot) {
    setupWorkspaceContext(contextRoot, contextOptions);
  }
}
