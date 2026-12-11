import type { ProjectGraph } from '../../config/project-graph';
import { type PluginConfiguration } from '../../config/nx-json';
import { customDimensions, PERF_SPAN_SAMPLE_RATE } from '../../analytics';
import {
  AggregateCreateNodesError,
  coerceToError,
  isAggregateCreateNodesError,
} from '../error-types';
import type { RawProjectGraphDependency } from '../project-graph-builder';
import type {
  CreateDependenciesContext,
  CreateMetadataContext,
  CreateNodesContext,
  CreateNodesResult,
  NxPlugin,
  PreTasksExecutionContext,
  ProjectsMetadata,
} from './public-api';
import { isIsolationEnabled } from './isolation/enabled';
import { emitPluginWorkerLog } from './isolation/worker-streaming';
import { forwardHookOutput } from './forward-hook-output';
import { isOnDaemon } from '../../daemon/is-on-daemon';
import { handleImport } from '../../utils/handle-import';
import {
  rehydrateTerminalOutputs,
  type MaybeStubbedPostTasksExecutionContext,
} from './task-results-stub';
import type { NxPluginCapabilities } from './nx-plugin-capabilities';

/**
 * NOTE: Avoid using `import type` with this class. It causes issues with
 * jest's module resolution when running tests in projects that import
 * the devkit-internals
 */
export class LoadedNxPlugin {
  readonly name: string;
  readonly createNodes?: [
    filePattern: string,
    // The create nodes function takes all matched files instead of just one, and includes
    // the result's context.
    fn: (
      matchedFiles: string[],
      context: CreateNodesContext
    ) => Promise<
      Array<readonly [plugin: string, file: string, result: CreateNodesResult]>
    >,
  ];
  readonly createDependencies?: (
    context: CreateDependenciesContext
  ) => Promise<RawProjectGraphDependency[]>;
  readonly createMetadata?: (
    graph: ProjectGraph,
    context: CreateMetadataContext
  ) => Promise<ProjectsMetadata>;
  readonly preTasksExecution?: (
    context: PreTasksExecutionContext
  ) => Promise<NodeJS.ProcessEnv>;
  readonly postTasksExecution?: (
    context: MaybeStubbedPostTasksExecutionContext
  ) => Promise<void>;

  readonly options?: unknown;
  readonly include?: string[];
  readonly exclude?: string[];

  /**
   * Notifies the plugin that a phase was aborted mid-flight.
   * Overridden by IsolatedPlugin to reset lifecycle phase tracking so
   * the worker can still shut down properly.
   *
   * @param phase The phase that was aborted (e.g. 'graph').
   * @param lastCompletedHook The last hook that was called before the
   *   abort (e.g. 'createNodes').
   */
  notifyPhaseAborted?(phase: string, lastCompletedHook: string): void;

  /**
   * Forwards updated environment variables to the plugin worker process.
   * Only meaningful for isolated plugins; in-process plugins share the
   * daemon's process.env automatically.
   */
  setWorkerEnv?(env: Record<string, string>): Promise<void>;

  constructor(
    plugin: NxPlugin,
    pluginDefinition: PluginConfiguration,
    public readonly index?: number
  ) {
    this.name = plugin.name;
    if (typeof pluginDefinition !== 'string') {
      this.options = pluginDefinition.options;
      this.include = pluginDefinition.include;
      this.exclude = pluginDefinition.exclude;
    }

    // Fall back to `createNodesV2` for plugins authored against the old name.
    const createNodesImpl =
      plugin.createNodes ??
      (plugin as { createNodesV2?: NxPlugin['createNodes'] }).createNodesV2;
    if (createNodesImpl) {
      this.createNodes = [
        createNodesImpl[0],
        async (configFiles, context) => {
          const result = await createNodesImpl[1](
            configFiles,
            this.options,
            context
          );
          return result.map((r) => [this.name, r[0], r[1]]);
        },
      ];
    }

    if (this.createNodes) {
      const inner = this.createNodes[1];
      this.createNodes[1] = async (...args) => {
        performance.mark(`${plugin.name}:createNodes - start`);
        let projectCount = 0;
        try {
          const result = (await inner(...args)).map(
            ([pluginName, file, r]) =>
              [pluginName, file, withoutUndefinedValues(r)] as const
          );
          for (const [, , r] of result) {
            projectCount += Object.keys(r.projects ?? {}).length;
          }
          return result;
        } catch (e) {
          if (isAggregateCreateNodesError(e)) {
            const partialResults = e.partialResults.map(
              ([file, r]) => [file, withoutUndefinedValues(r)] as const
            );
            if (
              partialResults.every(([, r], i) => r === e.partialResults[i][1])
            ) {
              throw e;
            }
            // Fresh tuples, as the constructor coerces each error in place.
            throw new AggregateCreateNodesError(
              e.errors.map(([file, error]): [string | null, Error] => [
                file,
                error,
              ]),
              partialResults
            );
          }
          // The underlying plugin errored out. We can't know any partial results.
          throw new AggregateCreateNodesError([[null, coerceToError(e)]], []);
        } finally {
          performance.mark(`${plugin.name}:createNodes - end`);
          performance.measure(`${plugin.name}:createNodes`, {
            start: `${plugin.name}:createNodes - start`,
            end: `${plugin.name}:createNodes - end`,
            detail: {
              track: true,
              ...(customDimensions && {
                [customDimensions.projectCount]: projectCount,
                [customDimensions.sampleRate]: PERF_SPAN_SAMPLE_RATE,
              }),
            },
          });
        }
      };
    }

    const { createDependencies, createMetadata, preTasksExecution } = plugin;

    if (createDependencies) {
      this.createDependencies = async (context) =>
        createDependencies.call(plugin, this.options, context);
    }

    if (createMetadata) {
      this.createMetadata = async (graph, context) =>
        createMetadata.call(plugin, graph, this.options, context);
    }

    if (preTasksExecution) {
      this.preTasksExecution = async (context: PreTasksExecutionContext) => {
        const updates: NodeJS.ProcessEnv = {};
        let originalEnv = process.env;
        // Imported on use: the client is a large module, and a plugin worker
        // has its answer from `isIsolationEnabled` first.
        if (
          isIsolationEnabled() ||
          (
            await handleImport<typeof import('../../daemon/client/client')>(
              '../../daemon/client/client.js',
              __dirname
            )
          ).isDaemonEnabled()
        ) {
          process.env = new Proxy<NodeJS.ProcessEnv>(originalEnv, {
            set: (target, key: string, value) => {
              target[key] = value;
              updates[key] = value;
              return true;
            },
          });
        }
        await runTasksExecutionHook(context.id, () =>
          preTasksExecution.call(plugin, this.options, context)
        );
        // This doesn't revert env changes, as the proxy still updates
        // originalEnv, rather it removes the proxy.
        process.env = originalEnv;

        return updates;
      };
    }

    const { postTasksExecution } = plugin;
    if (postTasksExecution) {
      // The single rehydration point: every transport hands its context
      // straight here, so a context bound for an isolated plugin stays stubbed
      // across that second hop rather than being read and re-stubbed.
      this.postTasksExecution = async (
        context: MaybeStubbedPostTasksExecutionContext
      ) => {
        const rehydrated = await rehydrateTerminalOutputs(context);
        await runTasksExecutionHook(context.id, () =>
          postTasksExecution.call(plugin, this.options, rehydrated)
        );
      };
    }
  }

  capabilities(): NxPluginCapabilities {
    return {
      createNodesPattern: this.createNodes?.[0],
      hasCreateDependencies: !!this.createDependencies,
      hasCreateMetadata: !!this.createMetadata,
      hasPreTasksExecution: !!this.preTasksExecution,
      hasPostTasksExecution: !!this.postTasksExecution,
    };
  }
}

export type LoadedNxPluginWith<K extends keyof LoadedNxPlugin> =
  LoadedNxPlugin & { readonly [P in K]-?: NonNullable<LoadedNxPlugin[P]> };

/**
 * Drops `undefined` values (`null` in arrays) like the default JSON transport,
 * so results from in-process plugins or the v8 serializer can't override an
 * earlier plugin's value with `undefined`. Copies what it changes instead of
 * writing to plugin-owned objects.
 */
function withoutUndefinedValues<T>(value: T): T {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    let copy: unknown[] | undefined;
    for (let i = 0; i < value.length; i++) {
      const item = value[i];
      const normalized =
        item === undefined ? null : withoutUndefinedValues(item);
      if (!copy && normalized !== item) {
        copy = value.slice(0, i);
      }
      copy?.push(normalized);
    }
    return (copy ?? value) as T;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  let entries: Array<[string, unknown]> | undefined;
  for (let i = 0; i < keys.length; i++) {
    const item = record[keys[i]];
    const normalized =
      item === undefined ? undefined : withoutUndefinedValues(item);
    if (!entries && (item === undefined || normalized !== item)) {
      entries = keys.slice(0, i).map((key) => [key, record[key]]);
    }
    if (entries && normalized !== undefined) {
      entries.push([keys[i], normalized]);
    }
  }
  // `Object.fromEntries` defines own properties, so a `__proto__` key stays
  // a key instead of setting the copy's prototype.
  return (entries ? Object.fromEntries(entries) : value) as T;
}

/**
 * Runs a task execution hook of the run `id`. In the daemon and in its
 * plugin workers, the hook's stdout and stderr are the daemon log file,
 * so its output is forwarded as log lines to the client that asked for
 * the hooks. A plugin worker of the CLI is left alone: its stdout and
 * stderr are already piped to the terminal.
 */
async function runTasksExecutionHook(
  id: string,
  hook: () => void | Promise<void>
): Promise<void> {
  if (global.NX_PLUGIN_WORKER && process.env.NX_DAEMON_PROCESS === 'true') {
    return forwardHookOutput(
      (level, message) => emitPluginWorkerLog(level, message, id),
      hook
    );
  }
  if (isOnDaemon()) {
    // Imported on use: a plugin worker loads this file too, and the
    // daemon's server modules have no place in its startup.
    const { serverLogger } = await handleImport<
      typeof import('../../daemon/logger')
    >('../../daemon/logger.js', __dirname);
    return forwardHookOutput(
      (level, message) =>
        serverLogger.logToTasksExecutionClient(id, message, level),
      hook
    );
  }
  await hook();
}
