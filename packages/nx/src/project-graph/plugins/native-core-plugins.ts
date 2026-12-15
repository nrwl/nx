import { join } from 'node:path';
import type { NxJsonConfiguration } from '../../config/nx-json';
import {
  createNodesWithNativeCorePlugin,
  IS_WASM,
  nativeExperimentEnabled,
} from '../../native';
import * as PackageJsonPlugin from '../../plugins/package-json';
import { buildPackageJsonPatterns } from '../../plugins/package-json/create-nodes';
import { ProjectJsonProjectsPlugin } from '../../plugins/project-json/build-nodes/project-json';
import { readJsonFile } from '../../utils/fileutils';
import { hasNxJsPlugin } from '../../utils/has-nx-js-plugin';
import {
  detectPackageManager,
  getPackageManagerCommand,
} from '../../utils/package-manager';
import { AggregateCreateNodesError } from '../error-types';
import { isIsolationEnabled } from './isolation/enabled';
import { LoadedNxPlugin } from './loaded-nx-plugin';
import type { NxPlugin } from './public-api';

/**
 * Nx's default plugins that Rust implements: on the native path they run in
 * this process rather than in a worker, and the Rust graph build runs them
 * without crossing into JS.
 */
const nativeCorePlugins: Record<string, NxPlugin> = {
  [join(__dirname, '../../plugins/package-json')]: PackageJsonPlugin,
  [join(__dirname, '../../plugins/project-json/build-nodes/project-json')]:
    ProjectJsonProjectsPlugin,
};

/** What the package.json core plugin reads from the environment. */
export interface PackageJsonEnvironment {
  positivePatterns: string[];
  negativePatterns: string[];
  inferAllPackageJsons: boolean;
  runCommandPrefix: string;
  runCommandSuffix: string;
  nxJsResolvable: boolean;
}

export function readPackageJsonEnvironment(
  workspaceRoot: string
): PackageJsonEnvironment {
  const patterns = buildPackageJsonPatterns(workspaceRoot, (file) =>
    readJsonFile(join(workspaceRoot, file))
  );
  const script = '\0script\0';
  const [runCommandPrefix, runCommandSuffix = ''] = getPackageManagerCommand(
    detectPackageManager(workspaceRoot),
    workspaceRoot
  )
    .run(script)
    .split(script);
  return {
    positivePatterns: patterns.positive,
    negativePatterns: patterns.negative,
    inferAllPackageJsons: process.env.NX_INFER_ALL_PACKAGE_JSONS === 'true',
    runCommandPrefix,
    runCommandSuffix,
    nxJsResolvable: hasNxJsPlugin(workspaceRoot, workspaceRoot),
  };
}

/** Whether Rust runs this default plugin itself, with no worker. */
export function isNativeCorePluginPath(pluginPath: string): boolean {
  return pluginPath in nativeCorePlugins;
}

const loaded = new WeakSet<LoadedNxPlugin>();

export function loadNativeCorePlugin(
  pluginPath: string
): LoadedNxPlugin | undefined {
  const plugin = nativeCorePlugins[pluginPath];
  if (
    !plugin?.createNodes ||
    IS_WASM ||
    !nativeExperimentEnabled() ||
    !isIsolationEnabled()
  ) {
    return undefined;
  }
  const native = new LoadedNxPlugin(
    {
      name: plugin.name,
      createNodes: [
        plugin.createNodes[0],
        (configFiles, _options, context) => {
          const { results, errors } = createNodesWithNativeCorePlugin(
            plugin.name,
            [...configFiles],
            context.workspaceRoot,
            context.nxJsonConfiguration as NxJsonConfiguration,
            readPackageJsonEnvironment(context.workspaceRoot)
          );
          if (errors.length > 0) {
            throw new AggregateCreateNodesError(
              errors.map(([file, message]) => [file, new Error(message)]),
              results
            );
          }
          return results;
        },
      ],
    },
    pluginPath
  );
  loaded.add(native);
  return native;
}

export function isNativeCorePlugin(plugin: LoadedNxPlugin): boolean {
  return loaded.has(plugin);
}
