import { performance } from 'perf_hooks';

import { join } from 'path';
import { customDimensions, PERF_SPAN_SAMPLE_RATE } from '../analytics';
import { readNxJson } from '../config/nx-json';
import { ProjectGraph } from '../config/project-graph';
import {
  ProjectConfiguration,
  ProjectsConfigurations,
} from '../config/workspace-json-project-json';
import { daemonClient } from '../daemon/client';
import { isOnDaemon } from '../daemon/is-on-daemon';
import { sandboxSocketHint } from '../daemon/sandbox-socket-hint';
import {
  disableDaemonForThisProcess,
  markDaemonAsDisabled,
  writeDaemonLogs,
} from '../daemon/tmp-dir';
import { FileLock, IS_WASM } from '../native-bindings';
import { workspaceDataDirectory } from '../utils/cache-directory';
import { preventRecursionInGraphConstruction } from './prevent-recursion';
import {
  buildProjectGraphWithEngine,
  leavesEngineForTs,
  usesNativeProjectGraphEngine,
} from './native-project-graph-engine';
import type { NxPluginCapabilities } from './plugins/nx-plugin-capabilities';
import { DelayedSpinner } from '../utils/delayed-spinner';
import { fileExists } from '../utils/fileutils';
import { isSandbox } from '../utils/is-sandbox';
import { logger } from '../utils/logger';
import { output } from '../utils/output';
import { stripIndents } from '../utils/strip-indents';
import { workspaceRoot } from '../utils/workspace-root';
import { refreshWorkspaceContext } from '../utils/workspace-context';
import {
  buildProjectGraphUsingProjectFileMap,
  hydrateFileMap,
} from './build-project-graph';
import {
  AggregateProjectGraphError,
  formatProjectGraphError,
  isAggregateProjectGraphError,
  ProjectConfigurationsError,
  ProjectGraphError,
  type ProjectGraphErrorTypes,
  StaleProjectGraphCacheError,
} from './error-types';
import { type NativeGraphOutput } from './build-project-graph-native';
import {
  type AnyFileMapCache,
  type NativeFileMapCache,
  readFileMapCache,
  readProjectGraphCache,
  readSourceMapsCache,
  writeCache,
  writeNativeCache,
  nxFileMap,
} from './nx-deps-cache';
import {
  getNxPluginCapabilitiesStore,
  noteGraphReadFromCache,
} from './plugins/nx-plugin-capabilities';
import {
  getPluginsSeparated,
  type SeparatedPlugins,
} from './plugins/get-plugins';
import type { LoadedNxPlugin } from './plugins/loaded-nx-plugin';
import type { ConfigurationSourceMaps } from './utils/project-configuration/source-maps';
import type { NxJsonConfiguration } from '../config/nx-json';
import { ConfigurationResult } from './utils/project-configuration-utils';
import {
  retrieveProjectConfigurations,
  retrieveWorkspaceFiles,
} from './utils/retrieve-workspace-files';
import { handleImport } from '../utils/handle-import';

declare global {
  var NX_GRAPH_CREATION: boolean | undefined;
}

/**
 * Synchronously reads the latest cached copy of the workspace's ProjectGraph.
 *
 * @param {number} [minimumComputedAt] - The minimum timestamp that the cached ProjectGraph must have been computed at.
 * @throws {Error} if there is no cached ProjectGraph to read from
 */
export function readCachedProjectGraph(
  minimumComputedAt?: number
): ProjectGraph {
  const cached = readProjectGraphCache(minimumComputedAt);
  if (!cached) {
    throw noCachedProjectGraphError();
  }
  return cached.projectGraph;
}

function noCachedProjectGraphError(): Error {
  const angularSpecificError = fileExists(`${workspaceRoot}/angular.json`)
    ? stripIndents`
      Make sure invoke 'node ./decorate-angular-cli.js' in your postinstall script.
      The decorated CLI will compute the project graph.
      'ng --help' should say 'Smart Monorepos · Fast Builds'.
      `
    : '';

  return new Error(stripIndents`
      [readCachedProjectGraph] ERROR: No cached ProjectGraph is available.

      If you are leveraging \`readCachedProjectGraph()\` directly then you will need to refactor your usage to first ensure that
      the ProjectGraph is created by calling \`await createProjectGraphAsync()\` somewhere before attempting to read the data.

      If you encounter this error as part of running standard \`nx\` commands then please open an issue on https://github.com/nrwl/nx

      ${angularSpecificError}
    `);
}

export function readCachedProjectConfiguration(
  projectName: string
): ProjectConfiguration {
  const graph = readCachedProjectGraph();
  const node = graph.nodes[projectName];
  try {
    return node.data;
  } catch (e) {
    throw new Error(`Cannot find project: '${projectName}' in your workspace.`);
  }
}

// Keyed by ProjectGraph reference — GC-friendly, no manual invalidation needed.
const projectsConfigCache = new WeakMap<ProjectGraph, ProjectsConfigurations>();

/**
 * Get the {@link ProjectsConfigurations} from the {@link ProjectGraph}
 *
 * The result is memoized on the ProjectGraph instance. During a single run the
 * graph never changes, so repeated callers (e.g. one per task during hashing)
 * share the same object without repeating the O(projects) conversion.
 */
export function readProjectsConfigurationFromProjectGraph(
  projectGraph: ProjectGraph
): ProjectsConfigurations {
  let cached = projectsConfigCache.get(projectGraph);
  if (!cached) {
    cached = {
      projects: Object.fromEntries(
        Object.entries(projectGraph.nodes).map(([project, { data }]) => [
          project,
          data,
        ])
      ),
      version: 2,
    };
    projectsConfigCache.set(projectGraph, cached);
  }
  return cached;
}

/** The engine's build, or `undefined` when its plugins must run in process. */
async function buildWithEngine(cacheEnabled: boolean) {
  performance.mark('build-project-graph-using-project-file-map:start');
  try {
    return await buildProjectGraphWithEngine(cacheEnabled ? nxFileMap : null);
  } catch (e) {
    if (leavesEngineForTs(e)) {
      return undefined;
    }
    throw e;
  } finally {
    performance.mark('build-project-graph-using-project-file-map:end');
    performance.measure(
      'createProjectGraphAsync >> build-project-graph-using-project-file-map',
      'build-project-graph-using-project-file-map:start',
      'build-project-graph-using-project-file-map:end'
    );
  }
}

export async function buildProjectGraphAndSourceMapsWithoutDaemon() {
  preventRecursionInGraphConstruction();
  // Answer from the plugins loaded below, not an earlier cached graph's rows.
  noteGraphReadFromCache(undefined);

  global.NX_GRAPH_CREATION = true;
  const nxJson = readNxJson();
  refreshWorkspaceContext(workspaceRoot);

  const cacheEnabled = process.env.NX_CACHE_PROJECT_GRAPH !== 'false';

  let build: {
    projectGraph: ProjectGraph;
    readonly sourceMaps: ConfigurationSourceMaps;
    projectFileMapCache: AnyFileMapCache | null;
    errors: ProjectGraphErrorTypes[];
    output?: NativeGraphOutput;
  };
  let capabilities: () => NxPluginCapabilities[];
  const built = usesNativeProjectGraphEngine()
    ? await buildWithEngine(cacheEnabled)
    : undefined;
  if (built) {
    build = built;
    capabilities = () => built.capabilities;
  } else {
    const separatedPlugins = await getPluginsSeparated(nxJson);
    const plugins = separatedPlugins.specifiedPlugins.concat(
      separatedPlugins.defaultPlugins
    );
    build = await buildProjectGraphInTs(
      separatedPlugins,
      plugins,
      nxJson,
      cacheEnabled
    );
    capabilities = () => plugins.map((plugin) => plugin.capabilities());
  }
  const { projectGraph, projectFileMapCache, errors } = build;
  const graphOutput = build.output;

  delete global.NX_GRAPH_CREATION;

  if (cacheEnabled) {
    const computedAt = Date.now();
    // Before the graph, so a cached graph never lacks its row.
    if (errors.length === 0) {
      getNxPluginCapabilitiesStore()?.record(computedAt, capabilities());
    }
    if (graphOutput && errors.length === 0) {
      await writeNativeCache(
        graphOutput,
        projectFileMapCache as NativeFileMapCache | null,
        computedAt
      );
    } else {
      writeCache(
        projectFileMapCache,
        projectGraph,
        build.sourceMaps,
        errors,
        computedAt
      );
    }
  }

  if (errors.length > 0) {
    throw new ProjectGraphError(errors, projectGraph, build.sourceMaps);
  }
  return build as {
    projectGraph: ProjectGraph;
    readonly sourceMaps: ConfigurationSourceMaps;
  };
}

async function buildProjectGraphInTs(
  separatedPlugins: SeparatedPlugins,
  plugins: LoadedNxPlugin[],
  nxJson: NxJsonConfiguration,
  cacheEnabled: boolean
): Promise<{
  projectGraph: ProjectGraph;
  sourceMaps: ConfigurationSourceMaps;
  projectFileMapCache: AnyFileMapCache | null;
  errors: ProjectGraphErrorTypes[];
}> {
  performance.mark('retrieve-project-configurations:start');
  let configurationResult: ConfigurationResult;
  let projectConfigurationsError: ProjectConfigurationsError | undefined;
  try {
    configurationResult = await retrieveProjectConfigurations(
      separatedPlugins,
      workspaceRoot,
      nxJson
    );
  } catch (e) {
    if (e instanceof ProjectConfigurationsError) {
      projectConfigurationsError = e;
      configurationResult = e.partialProjectConfigurationsResult;
    } else {
      throw e;
    }
  }
  const { projects, externalNodes, sourceMaps, projectRootMap } =
    configurationResult;
  performance.mark('retrieve-project-configurations:end');
  performance.measure(
    'createProjectGraphAsync >> retrieve-project-configurations',
    'retrieve-project-configurations:start',
    'retrieve-project-configurations:end'
  );

  performance.mark('retrieve-workspace-files:start');
  const { fileMap, rustReferences } = await retrieveWorkspaceFiles(
    workspaceRoot,
    projectRootMap
  );
  performance.mark('retrieve-workspace-files:end');
  performance.measure(
    'createProjectGraphAsync >> retrieve-workspace-files',
    'retrieve-workspace-files:start',
    'retrieve-workspace-files:end'
  );

  performance.mark('build-project-graph-using-project-file-map:start');
  let projectGraphError: AggregateProjectGraphError | undefined;
  let projectGraph: ProjectGraph;
  let projectFileMapCache: AnyFileMapCache | null;
  try {
    ({ projectGraph, projectFileMapCache } =
      await buildProjectGraphUsingProjectFileMap(
        projects,
        externalNodes,
        fileMap,
        rustReferences,
        cacheEnabled ? readFileMapCache() : null,
        plugins,
        sourceMaps
      ));
  } catch (e) {
    if (isAggregateProjectGraphError(e)) {
      projectGraph = e.partialProjectGraph;
      projectFileMapCache = null;
      projectGraphError = e;
    } else {
      throw e;
    }
  }
  performance.mark('build-project-graph-using-project-file-map:end');
  performance.measure(
    'createProjectGraphAsync >> build-project-graph-using-project-file-map',
    'build-project-graph-using-project-file-map:start',
    'build-project-graph-using-project-file-map:end'
  );

  return {
    projectGraph,
    sourceMaps,
    projectFileMapCache,
    errors: [
      ...(projectConfigurationsError?.errors ?? []),
      ...(projectGraphError?.errors ?? []),
    ],
  };
}

export function handleProjectGraphError(
  opts: { exitOnError: boolean },
  e: unknown
): never {
  if (opts.exitOnError) {
    const isVerbose = process.env.NX_VERBOSE_LOGGING === 'true';
    if (e instanceof ProjectGraphError) {
      output.error(formatProjectGraphError(e, isVerbose));
    } else if (
      typeof e === 'object' &&
      e !== null &&
      'message' in e &&
      typeof e.message === 'string'
    ) {
      const lines = e.message.split('\n');
      output.error({
        title: lines[0],
        bodyLines: lines.slice(1),
      });
      if (isVerbose) {
        console.error(e);
      }
    } else {
      console.error(e);
    }
    process.exit(1);
  } else {
    throw e;
  }
}

async function readCachedGraphAndHydrateFileMap(minimumComputedAt?: number) {
  const cached = readProjectGraphCache(minimumComputedAt);
  if (!cached) {
    throw noCachedProjectGraphError();
  }
  const graph = cached.projectGraph;
  noteGraphReadFromCache(cached.computedAt);
  const projectRootMap = Object.fromEntries(
    Object.entries(graph.nodes).map(([project, { data }]) => [
      data.root,
      project,
    ])
  );
  const { fileMap, rustReferences } = await retrieveWorkspaceFiles(
    workspaceRoot,
    projectRootMap
  );
  hydrateFileMap(fileMap, rustReferences);
  return graph;
}

let projectGraphToReuse: ProjectGraph | undefined;

/**
 * Makes `createProjectGraphAsync` return `projectGraph` while `fn` runs. Only
 * for a caller that knows the workspace cannot change under `fn`.
 */
export async function reuseProjectGraphWhile<T>(
  projectGraph: ProjectGraph,
  fn: () => Promise<T>
): Promise<T> {
  const previous = projectGraphToReuse;
  projectGraphToReuse = projectGraph;
  try {
    return await fn();
  } finally {
    projectGraphToReuse = previous;
  }
}

/**
 * Computes and returns a ProjectGraph.
 *
 * Nx will compute the graph either in a daemon process or in the current process.
 *
 * Nx will compute it in the current process if:
 * * The process is running in CI (CI env variable is to true or other common variables used by CI providers are set).
 * * It is running in the docker container.
 * * The daemon process is disabled because of the previous error when starting the daemon.
 * * `NX_DAEMON` is set to `false`.
 * * `useDaemonProcess` is set to false in the options of the tasks runner inside `nx.json`
 *
 * `NX_DAEMON` env variable takes precedence:
 * * If it is set to true, the daemon will always be used.
 * * If it is set to false, the graph will always be computed in the current process.
 *
 * Tip: If you want to debug project graph creation, run your command with NX_DAEMON=false.
 *
 * Nx uses two layers of caching: the information about explicit dependencies stored on the disk and the information
 * stored in the daemon process. To reset both run: `nx reset`.
 */
export async function createProjectGraphAsync(
  opts: { exitOnError: boolean; resetDaemonClient?: boolean } = {
    exitOnError: false,
    resetDaemonClient: false,
  }
): Promise<ProjectGraph> {
  if (projectGraphToReuse) {
    return projectGraphToReuse;
  }

  if (process.env.NX_FORCE_REUSE_CACHED_GRAPH === 'true') {
    try {
      // If no cached graph is found, we will fall through to the normal flow
      const graph = await readCachedGraphAndHydrateFileMap();
      return graph;
    } catch (e) {
      if (e instanceof ProjectGraphError) {
        throw e;
      }
      logger.verbose('Unable to use cached project graph', e);
    }
  }

  const projectGraphAndSourceMaps =
    await createProjectGraphAndSourceMapsAsync(opts);
  return projectGraphAndSourceMaps.projectGraph;
}

export async function createProjectGraphAndSourceMapsAsync(
  opts: { exitOnError: boolean; resetDaemonClient?: boolean } = {
    exitOnError: false,
    resetDaemonClient: false,
  }
) {
  performance.mark('createProjectGraphAsync:start');

  // If we're already on the daemon, return the in-memory graph directly
  // instead of making an IPC call back to ourselves.
  if (isOnDaemon()) {
    const { currentProjectGraph, currentSourceMaps } = await handleImport(
      '../daemon/server/project-graph-incremental-recomputation.js',
      __dirname
    );
    if (currentProjectGraph) {
      performance.mark('createProjectGraphAsync:end');
      performance.measure('createProjectGraphAsync', {
        start: 'createProjectGraphAsync:start',
        end: 'createProjectGraphAsync:end',
        detail: {
          track: true,
          ...(customDimensions && {
            [customDimensions.projectCount]: Object.keys(
              currentProjectGraph.nodes
            ).length,
            [customDimensions.sampleRate]: PERF_SPAN_SAMPLE_RATE,
          }),
        },
      });
      return {
        projectGraph: currentProjectGraph,
        sourceMaps: currentSourceMaps,
      };
    }
  }

  if (!daemonClient.enabled()) {
    daemonClient.warnIfDisabledByMarker();
    const lock = !IS_WASM
      ? new FileLock(join(workspaceDataDirectory, 'project-graph.lock'))
      : null;
    let holdingLock = lock?.tryLock() ?? false;

    while (lock && !holdingLock) {
      logger.verbose(
        'Waiting for graph construction in another process to complete'
      );
      const spinner = new DelayedSpinner(
        'Waiting for graph construction in another process to complete'
      );
      const start = Date.now();
      try {
        await lock.wait();
        // A graph computed after this process started waiting is the holder's.
        const graph = await readCachedGraphAndHydrateFileMap(start);
        const sourceMaps = readSourceMapsCache();
        if (!sourceMaps) {
          throw new Error(
            'The project graph was computed in another process, but the source maps are missing.'
          );
        }
        return { projectGraph: graph, sourceMaps };
      } catch (e) {
        if (!(e instanceof StaleProjectGraphCacheError)) {
          throw e;
        }
        // The holder stopped without writing a graph: build it here, or wait for
        // whoever took the lock first.
        holdingLock = lock.tryLock();
      } finally {
        spinner.cleanup();
      }
    }
    try {
      const res = await buildProjectGraphAndSourceMapsWithoutDaemon();
      performance.mark('createProjectGraphAsync:end');
      performance.measure('createProjectGraphAsync', {
        start: 'createProjectGraphAsync:start',
        end: 'createProjectGraphAsync:end',
        detail: {
          track: true,
          ...(customDimensions && {
            [customDimensions.projectCount]: Object.keys(res.projectGraph.nodes)
              .length,
            [customDimensions.sampleRate]: PERF_SPAN_SAMPLE_RATE,
          }),
        },
      });
      return res;
    } catch (e) {
      handleProjectGraphError(opts, e);
    } finally {
      if (lock && holdingLock) {
        lock.unlock();
      }
    }
  } else {
    try {
      const projectGraphAndSourceMaps =
        await daemonClient.getProjectGraphAndSourceMaps();
      performance.mark('createProjectGraphAsync:end');
      performance.measure('createProjectGraphAsync', {
        start: 'createProjectGraphAsync:start',
        end: 'createProjectGraphAsync:end',
        detail: {
          track: true,
          ...(customDimensions && {
            [customDimensions.projectCount]: Object.keys(
              projectGraphAndSourceMaps.projectGraph.nodes
            ).length,
            [customDimensions.sampleRate]: PERF_SPAN_SAMPLE_RATE,
          }),
        },
      });
      return projectGraphAndSourceMaps;
    } catch (e) {
      const message =
        typeof e === 'object' &&
        e !== null &&
        'message' in e &&
        typeof e.message === 'string'
          ? e.message
          : undefined;
      if (message && message.indexOf('inotify_add_watch') > -1) {
        // common errors with the daemon due to OS settings (cannot watch all the files available)
        output.note({
          title: `Unable to start Nx Daemon due to the limited amount of inotify watches, continuing without the daemon.`,
          bodyLines: [
            'For more information read: https://askubuntu.com/questions/1088272/inotify-add-watch-failed-no-space-left-on-device',
            daemonDisabledNotice(false),
          ],
        });
        disableDaemonForThisProcess(message);
        markDaemonAsDisabled(message);
        daemonClient.reset();
        return buildProjectGraphAndSourceMapsWithoutDaemon();
      }

      if (
        message !== undefined &&
        typeof e === 'object' &&
        e !== null &&
        'daemonPermissionError' in e &&
        e.daemonPermissionError
      ) {
        // Disabled for this process only: unlike the inotify limit above, a
        // socket owned by someone else stops being there when it is removed or
        // the machine reboots, and disabling until `nx reset` would outlive the
        // cause and hide the fix from anyone who followed the advice.
        // Keep the message's first line: it carries the errno, and this branch
        // does not call writeDaemonLogs, so dropping it loses the errno for good.
        const [summary, ...details] = message.split('\n');
        // On stderr: the command's own output, such as `show projects --json`,
        // follows on stdout
        output.warn({
          title: `${summary} Continuing without the daemon.`,
          // The blank line after the summary separates paragraphs when the
          // message is printed as one blob; as bodyLines it is a leading gap.
          bodyLines: details[0] === '' ? details.slice(1) : details,
        });
        // Otherwise the daemonless build's own daemon calls start the daemon
        // again and hit the same refusal. The reset clears the memoized
        // `enabled()` so the disable is read.
        disableDaemonForThisProcess(message);
        daemonClient.reset();
        return buildProjectGraphAndSourceMapsWithoutDaemon();
      }

      if (
        message !== undefined &&
        typeof e === 'object' &&
        e !== null &&
        'internalDaemonError' in e &&
        e.internalDaemonError
      ) {
        const errorLogFile = writeDaemonLogs(message);
        const sandboxed = isSandbox();
        // A sandbox refusal describes the environment and a transient failure
        // describes one moment. The on-disk marker would outlive both, since
        // only `nx reset` clears it.
        const forThisProcessOnly =
          sandboxed ||
          ('transientDaemonError' in e && e.transientDaemonError === true);
        output.warn({
          title: `Nx Daemon was not able to compute the project graph.`,
          bodyLines: [
            `Log file with the error: ${errorLogFile}`,
            // Inline rather than left to the log file, which an agent will
            // not open. This branch covers every internal daemon error,
            // including ones a sandbox cannot explain, so the issue link stays
            // either way.
            ...(sandboxed ? sandboxSocketHint() : []),
            `Please file an issue at https://github.com/nrwl/nx`,
            daemonDisabledNotice(forThisProcessOnly),
          ],
        });
        // The marker alone does not stop this process: NX_DAEMON=true overrides it.
        disableDaemonForThisProcess(message);
        if (!forThisProcessOnly) {
          markDaemonAsDisabled(message);
        }
        // `enabled()` memoizes its answer. Without clearing that, every later
        // daemon consumer in this process — task hashing, workspace context,
        // sync generators — starts the daemon again and waits out the full
        // connect budget, under a warning saying it is off.
        daemonClient.reset();
        return buildProjectGraphAndSourceMapsWithoutDaemon();
      }

      handleProjectGraphError(opts, e);
    } finally {
      if (opts.resetDaemonClient) {
        daemonClient.reset();
      }
    }
  }
}

// NX_DAEMON=true overrides the marker, so the next command uses the daemon again.
function daemonDisabledNotice(forThisProcessOnly: boolean) {
  return forThisProcessOnly || process.env.NX_DAEMON === 'true'
    ? 'Nx Daemon is disabled for this command.'
    : 'Nx Daemon is going to be disabled until you run "nx reset".';
}
