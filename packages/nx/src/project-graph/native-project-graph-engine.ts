import type { PluginConfiguration } from '../config/nx-json';
import { readNxJson } from '../config/nx-json';
import type { ProjectConfiguration } from '../config/workspace-json-project-json';
import { getPluginOsSocketPath } from '../daemon/socket-utils';
import {
  IS_WASM,
  nativeExperimentEnabled,
  type GraphPluginInfo,
  type PluginEnvFailure,
  type ProjectGraphStatus,
  type ResolvedPlugin,
  type WorkspaceContext,
} from '../native-bindings';
import { getNxRequirePaths } from '../utils/installation-directory';
import { getWorkspaceContext } from '../utils/workspace-context';
import { workspaceRoot } from '../utils/workspace-root';
import {
  readNativeGraphInput,
  resolveContinuousExecutors,
  toNativeGraphBuild,
  trackGraphHooks,
  type NativeGraphBuild,
} from './build-project-graph-native';
import { isolationRefused, refuseIsolation } from './plugins/get-plugins';
import { isIsolationEnabled } from './plugins/isolation/enabled';
import {
  getPluginWorkerSocketId,
  handlePluginWorkerNotification,
  pluginWorkerEnv,
  pluginWorkerTemplate,
  registerPluginWorkerMetrics,
} from './plugins/isolation/isolated-plugin';
import { toPluginError } from './plugins/isolation/native-isolated-plugin';
import type { NxPluginCapabilities } from './plugins/nx-plugin-capabilities';
import {
  needsWorkspaceProjects,
  resolveNxPluginFromProjects,
} from './plugins/resolve-plugin';

/**
 * Whether the workspace context builds the graph: Rust loads the plugins and
 * runs every step, and JS answers only what needs Node. Plugins that run in
 * process leave the build to TS.
 */
export function usesNativeProjectGraphEngine(): boolean {
  return (
    !IS_WASM &&
    nativeExperimentEnabled() &&
    isIsolationEnabled() &&
    !isolationRefused()
  );
}

/**
 * Whether an engine build's `error` means the build moves to TS, because a
 * plugin worker was refused where `loadingMethod` would run it in process.
 * The engine is stopped when it does.
 */
export function leavesEngineForTs(error: unknown): boolean {
  if (!refuseIsolation(toPluginError(error))) {
    return false;
  }
  disposeNativeProjectGraphEngine();
  return true;
}

let configured: WorkspaceContext | undefined;

function configure(context: WorkspaceContext): void {
  if (configured === context) {
    return;
  }
  context.configureProjectGraph(
    // Async, so an nx.json caught half-written fails the build: an error
    // thrown to the binding is uncaught and ends the process.
    async () => readNativeGraphInput(readNxJson(workspaceRoot)),
    resolvePlugins,
    resolveContinuousExecutors,
    ({ level, message }) =>
      handlePluginWorkerNotification({
        type: 'emitLog',
        level: level as 'log' | 'warn' | 'error',
        message,
      }),
    // Through Node's streams, which the TUI silences while it draws.
    ({ stream, chunk }) =>
      (stream === 'stdout' ? process.stdout : process.stderr).write(chunk),
    ({ pid, name, index }) => registerPluginWorkerMetrics(pid, name, index)
  );
  configured = context;
}

/**
 * Has the workspace context rebuild the graph whenever its files change,
 * reporting each change and rebuild to `onStatus`. Idempotent per context;
 * the first build reads the file map cache at `fileMapCachePath`.
 */
export async function watchProjectGraphWithEngine(
  fileMapCachePath: string,
  onStatus: (status: ProjectGraphStatus) => void
): Promise<WorkspaceContext> {
  // Plugins start loading while the context walks the files.
  const context = getWorkspaceContext(workspaceRoot);
  configure(context);
  context.watchProjectGraph(fileMapCachePath, onStatus);
  return context;
}

/**
 * The watched graph for the files as of now, once the workspace context has
 * rebuilt it; only its revision when that is `knownRevision`.
 */
export async function currentProjectGraphFromEngine(
  context: WorkspaceContext,
  knownRevision?: number
): Promise<{ revision: number; build?: NativeGraphBuild }> {
  const { revision, build } = await context.projectGraph(knownRevision);
  return { revision, build: build ? toNativeGraphBuild(build) : undefined };
}

/**
 * Marks the watched graph stale for a change the workspace context cannot
 * see, such as the environment plugins run in.
 */
export function invalidateNativeProjectGraph(): void {
  configured?.invalidateProjectGraph();
}

/**
 * Rebuilds the watched graph if it failed, for a request that would otherwise
 * get the same failure again.
 */
export function retryNativeProjectGraph(): void {
  configured?.retryProjectGraph();
}

/**
 * Sends a client's `env` to the engine's plugin workers, resolving with the
 * plugins that did not take it. Workers it starts later get this process's.
 */
export async function setNativeProjectGraphWorkerEnv(
  env: Record<string, string>
): Promise<PluginEnvFailure[]> {
  return (
    (await configured?.setProjectGraphWorkerEnv(env, pluginWorkerEnv())) ?? []
  );
}

/** Stops the engine and its plugin workers; the next use configures another. */
export function disposeNativeProjectGraphEngine(): void {
  configured?.disposeProjectGraph();
  configured = undefined;
}

/**
 * Builds the graph in the workspace context, and returns it with the
 * capabilities of the plugins it ran. The context updates its last build;
 * its first reads the file map cache at `fileMapCachePath`, when given.
 */
export async function buildProjectGraphWithEngine(
  fileMapCachePath: string | null
): Promise<NativeGraphBuild & { capabilities: NxPluginCapabilities[] }> {
  // Plugins start loading while the context walks the files.
  const context = getWorkspaceContext(workspaceRoot);
  configure(context);
  let plugins: GraphPluginInfo[] = [];
  let progress: ReturnType<typeof trackGraphHooks> | undefined;
  try {
    const build = await context.buildProjectGraph(
      fileMapCachePath,
      (ready) => {
        plugins = ready;
        progress = trackGraphHooks(
          ready.map((plugin) => ({
            name: plugin.name,
            hasCreateNodes: !!plugin.createNodesPattern,
            hasCreateDependencies: plugin.hasCreateDependencies,
            hasCreateMetadata: plugin.hasCreateMetadata,
          }))
        );
      },
      (settled) => progress?.settled(settled)
    );
    return {
      ...toNativeGraphBuild(build),
      capabilities: plugins.map(({ name: _, ...capabilities }) => capabilities),
    };
  } finally {
    progress?.cleanup();
  }
}

/**
 * Resolves each configured plugin, and Nx's default plugins that still run in
 * a worker, to the options its host starts the worker with. `projects` are
 * what the default plugins found, which locate local plugins; without them,
 * the plugins that need them are left out.
 */
export async function resolvePlugins({
  plugins,
  defaultPlugins,
  projects,
}: {
  plugins: PluginConfiguration[];
  defaultPlugins: string[];
  projects: Record<string, ProjectConfiguration> | null;
}): Promise<ResolvedPlugin[]> {
  // Throws for a refused NX_SOCKET_DIR, and warns once about a fallback.
  getPluginOsSocketPath(getPluginWorkerSocketId());
  const paths = getNxRequirePaths(workspaceRoot);
  const resolve = (
    plugin: PluginConfiguration,
    index: number | undefined,
    isDefault: boolean
  ): ResolvedPlugin => {
    const moduleName = typeof plugin === 'string' ? plugin : plugin.plugin;
    const { name, pluginPath, shouldRegisterTSTranspiler } =
      resolveNxPluginFromProjects(
        moduleName,
        workspaceRoot,
        paths,
        projects ?? {}
      );
    return {
      options: {
        plugin,
        name,
        root: workspaceRoot,
        pluginPath,
        shouldRegisterTSTranspiler,
        workspaceRoot,
        worker: pluginWorkerTemplate(
          name,
          workspaceRoot,
          pluginPath,
          shouldRegisterTSTranspiler
        ),
      },
      index,
      isDefault,
    };
  };
  const moduleName = (plugin: PluginConfiguration) =>
    typeof plugin === 'string' ? plugin : plugin.plugin;
  return [
    ...plugins.flatMap((plugin, index) =>
      projects ||
      !needsWorkspaceProjects(moduleName(plugin), workspaceRoot, paths)
        ? [resolve(plugin, index, false)]
        : []
    ),
    ...defaultPlugins.map((path) => resolve(path, undefined, true)),
  ];
}
