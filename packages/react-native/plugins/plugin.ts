import {
  AggregateCreateNodesError,
  type CreateNodesContext,
  createNodesFromFiles,
  type CreateNodesResult,
  type CreateNodesResultArray,
  type CreateNodes,
} from '@nx/devkit/create-nodes';
import { loadConfigFile } from '@nx/devkit/internals/config-files';
import {
  getNamedInputs,
  calculateHashesForCreateNodes,
} from '@nx/devkit/internals/create-nodes';
import { hashObject } from '@nx/devkit/internals/hash';
import { getLockFileName } from '@nx/devkit/internals/lock-file-name';
import {
  PluginCache,
  workspaceDataDirectory,
} from '@nx/devkit/internals/plugin-cache';
import { readJsonFile } from '@nx/devkit/json';
import type { NxJsonConfiguration } from '@nx/devkit/nx-json';
import { detectPackageManager } from '@nx/devkit/package-manager';
import { joinPathFragments, offsetFromRoot } from '@nx/devkit/path';
import type { TargetConfiguration } from '@nx/devkit/project-configuration';
import { dirname, join } from 'path';
import { existsSync, readdirSync } from 'fs';

export interface ReactNativePluginOptions {
  startTargetName?: string;
  podInstallTargetName?: string;
  runIosTargetName?: string;
  runAndroidTargetName?: string;
  buildIosTargetName?: string;
  buildAndroidTargetName?: string;
  bundleTargetName?: string;
  syncDepsTargetName?: string;
  upgradeTargetName?: string;
}

type NormalizedReactNativePluginOptions = Required<ReactNativePluginOptions>;

type ReactNativeTargets = Record<
  string,
  TargetConfiguration<ReactNativePluginOptions>
>;

export const createNodes: CreateNodes<ReactNativePluginOptions> = [
  '**/app.{json,config.js,config.ts}',
  async (configFiles, options, context) => {
    const optionsHash = hashObject(options);
    const cachePath = join(
      workspaceDataDirectory,
      `react-native-${optionsHash}.hash`
    );
    const targetsCache = new PluginCache<ReactNativeTargets>(cachePath);
    const lockFileName = getLockFileName(
      detectPackageManager(context.workspaceRoot)
    );
    const normalizedOptions = normalizeOptions(options);

    try {
      const { entries, preErrors } = await filterReactNativeConfigs(
        configFiles,
        context
      );

      const projectHashes = await calculateHashesForCreateNodes(
        entries.map((e) => e.projectRoot),
        normalizedOptions,
        context,
        entries.map(() => [lockFileName])
      );

      let results: CreateNodesResultArray = [];
      let nodeErrors: Array<[string | null, Error]> = [];
      try {
        results = await createNodesFromFiles(
          (configFile, _, ctx, idx) =>
            createNodesInternal(
              configFile,
              normalizedOptions,
              ctx,
              targetsCache,
              projectHashes[idx]
            ),
          entries.map((e) => e.configFile),
          options,
          context
        );
      } catch (e) {
        if (e instanceof AggregateCreateNodesError) {
          results = e.partialResults ?? [];
          nodeErrors = e.errors;
        } else {
          throw e;
        }
      }

      const allErrors = [...preErrors, ...nodeErrors];
      if (allErrors.length > 0) {
        throw new AggregateCreateNodesError(allErrors, results);
      }
      return results;
    } finally {
      targetsCache.writeToDisk();
    }
  },
];

export const createNodesV2 = createNodes;

async function createNodesInternal(
  configFile: string,
  options: NormalizedReactNativePluginOptions,
  context: CreateNodesContext,
  targetsCache: PluginCache<ReactNativeTargets>,
  hash: string
): Promise<CreateNodesResult> {
  const projectRoot = dirname(configFile);

  if (!targetsCache.has(hash)) {
    targetsCache.set(
      hash,
      buildReactNativeTargets(projectRoot, options, context)
    );
  }

  return {
    projects: {
      [projectRoot]: {
        targets: targetsCache.get(hash),
      },
    },
  };
}

function buildReactNativeTargets(
  projectRoot: string,
  options: NormalizedReactNativePluginOptions,
  context: CreateNodesContext
) {
  const namedInputs = getNamedInputs(projectRoot, context);

  const targets: Record<string, TargetConfiguration> = {
    [options.startTargetName]: getStartTarget(projectRoot, context),
    [options.podInstallTargetName]: {
      command: `pod install`,
      options: { cwd: joinPathFragments(projectRoot, 'ios') },
      dependsOn: [`${options.syncDepsTargetName}`],
    },
    [options.runIosTargetName]: {
      command: `react-native run-ios`,
      continuous: true,
      options: { cwd: projectRoot },
    },
    [options.runAndroidTargetName]: {
      command: `react-native run-android`,
      continuous: true,
      options: { cwd: projectRoot },
    },
    [options.buildIosTargetName]: {
      command: `react-native build-ios`,
      options: { cwd: projectRoot },
      cache: true,
      dependsOn: [`^${options.buildIosTargetName}`],
      inputs: getInputs(namedInputs),
      outputs: [getOutputs(projectRoot, 'ios/build/Build/Products')],
    },
    [options.buildAndroidTargetName]: {
      command: `react-native build-android`,
      options: { cwd: projectRoot },
      cache: true,
      dependsOn: [`^${options.buildAndroidTargetName}`],
      inputs: getInputs(namedInputs),
      outputs: [getOutputs(projectRoot, 'android/app/build/outputs')],
    },
    [options.bundleTargetName]: {
      command: `react-native bundle`,
      options: { cwd: projectRoot },
      dependsOn: [`^${options.bundleTargetName}`],
      inputs: getInputs(namedInputs),
    },
    [options.syncDepsTargetName]: {
      executor: '@nx/react-native:sync-deps',
      continuous: false,
    },
    [options.upgradeTargetName]: {
      command: `react-native upgrade`,
      options: { cwd: projectRoot },
    },
  };

  return targets;
}

const METRO_REPORTER_PATH =
  'node_modules/@nx/react-native/dist/plugins/metro-reporter.js';

function getStartTarget(
  projectRoot: string,
  context: CreateNodesContext
): TargetConfiguration {
  const target: TargetConfiguration = {
    command: `react-native start`,
    continuous: true,
    options: { cwd: projectRoot },
  };
  // react-native start fails on a missing reporter, as when the plugin is
  // installed outside the root node_modules (e.g. .nx/installation)
  if (!existsSync(join(context.workspaceRoot, METRO_REPORTER_PATH))) {
    return target;
  }
  return {
    ...target,
    // Relative to the task's cwd, so the graph holds no machine-specific path
    command: `react-native start --custom-log-reporter-path ${offsetFromRoot(projectRoot)}${METRO_REPORTER_PATH}`,
    readyWhen: { signal: true },
  };
}

function getAppConfig(
  configFilePath: string,
  context: CreateNodesContext
): Promise<any> {
  const resolvedPath = join(context.workspaceRoot, configFilePath);

  return loadConfigFile(resolvedPath);
}

async function filterReactNativeConfigs(
  configFiles: readonly string[],
  context: CreateNodesContext
): Promise<{
  entries: Array<{ configFile: string; projectRoot: string }>;
  preErrors: Array<[string, Error]>;
}> {
  const preErrors: Array<[string, Error]> = [];
  const candidates = await Promise.all(
    configFiles.map(
      async (
        configFile
      ): Promise<{ configFile: string; projectRoot: string } | null> => {
        try {
          const projectRoot = dirname(configFile);
          const siblingFiles = readdirSync(
            join(context.workspaceRoot, projectRoot)
          );
          if (
            !siblingFiles.includes('package.json') ||
            !siblingFiles.includes('metro.config.js')
          ) {
            return null;
          }
          // Skip Expo projects; the @nx/expo plugin handles them.
          const packageJson = readJsonFile(
            join(context.workspaceRoot, projectRoot, 'package.json')
          );
          const appConfig = await getAppConfig(configFile, context);
          if (
            appConfig.expo ||
            packageJson.dependencies?.['expo'] ||
            packageJson.devDependencies?.['expo']
          ) {
            return null;
          }
          return { configFile, projectRoot };
        } catch (e) {
          preErrors.push([configFile, e as Error]);
          return null;
        }
      }
    )
  );
  return {
    entries: candidates.filter((c): c is NonNullable<typeof c> => c !== null),
    preErrors,
  };
}

function getInputs(
  namedInputs: NonNullable<NxJsonConfiguration['namedInputs']>
): TargetConfiguration['inputs'] {
  return [
    ...('production' in namedInputs
      ? ['default', '^production']
      : ['default', '^default']),
    {
      externalDependencies: ['react-native'],
    },
  ];
}

function getOutputs(projectRoot: string, dir: string) {
  if (projectRoot === '.') {
    return `{projectRoot}/${dir}`;
  } else {
    return `{workspaceRoot}/${projectRoot}/${dir}`;
  }
}

function normalizeOptions(
  options: ReactNativePluginOptions | undefined
): NormalizedReactNativePluginOptions {
  options ??= {};
  return Object.assign(options, {
    startTargetName: options.startTargetName ?? 'start',
    podInstallTargetName: options.podInstallTargetName ?? 'pod-install',
    runIosTargetName: options.runIosTargetName ?? 'run-ios',
    runAndroidTargetName: options.runAndroidTargetName ?? 'run-android',
    buildIosTargetName: options.buildIosTargetName ?? 'build-ios',
    buildAndroidTargetName: options.buildAndroidTargetName ?? 'build-android',
    bundleTargetName: options.bundleTargetName ?? 'bundle',
    syncDepsTargetName: options.syncDepsTargetName ?? 'sync-deps',
    upgradeTargetName: options.upgradeTargetName ?? 'upgrade',
  });
}
