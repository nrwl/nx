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
import { getReadyCheckReadyWhen } from '@nx/devkit/internals/ready-when';
import { readJsonFile } from '@nx/devkit/json';
import type { NxJsonConfiguration } from '@nx/devkit/nx-json';
import {
  detectPackageManager,
  getPackageManagerCommand,
} from '@nx/devkit/package-manager';
import type { TargetConfiguration } from '@nx/devkit/project-configuration';
import { addBuildAndWatchDepsTargets } from '@nx/js/internals/build-and-watch-deps';
import { dirname, join } from 'path';
import { readdirSync } from 'fs';

export interface ExpoPluginOptions {
  startTargetName?: string;
  serveTargetName?: string;
  runIosTargetName?: string;
  runAndroidTargetName?: string;
  exportTargetName?: string;
  prebuildTargetName?: string;
  installTargetName?: string;
  buildTargetName?: string;
  submitTargetName?: string;
  buildDepsTargetName?: string;
  watchDepsTargetName?: string;
}

type NormalizedExpoPluginOptions = ExpoPluginOptions &
  Required<
    Omit<ExpoPluginOptions, 'buildDepsTargetName' | 'watchDepsTargetName'>
  >;

type ExpoTargets = Record<string, TargetConfiguration<ExpoPluginOptions>>;

export const createNodes: CreateNodes<ExpoPluginOptions> = [
  '**/app.{json,config.js,config.ts}',
  async (configFiles, options, context) => {
    const optionsHash = hashObject(options);
    const cachePath = join(workspaceDataDirectory, `expo-${optionsHash}.hash`);
    const targetsCache = new PluginCache<ExpoTargets>(cachePath);
    const packageManager = detectPackageManager(context.workspaceRoot);
    const pmc = getPackageManagerCommand(packageManager);
    const lockFileName = getLockFileName(packageManager);
    const normalizedOptions = normalizeOptions(options);

    try {
      const { entries, preErrors } = await filterExpoConfigs(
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
              pmc,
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
  options: NormalizedExpoPluginOptions,
  context: CreateNodesContext,
  targetsCache: PluginCache<ExpoTargets>,
  pmc: ReturnType<typeof getPackageManagerCommand>,
  hash: string
): Promise<CreateNodesResult> {
  const projectRoot = dirname(configFile);

  if (!targetsCache.has(hash)) {
    targetsCache.set(
      hash,
      buildExpoTargets(projectRoot, options, context, pmc)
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

function buildExpoTargets(
  projectRoot: string,
  options: NormalizedExpoPluginOptions,
  context: CreateNodesContext,
  pmc: ReturnType<typeof getPackageManagerCommand>
) {
  const namedInputs = getNamedInputs(projectRoot, context);

  const targets: Record<string, TargetConfiguration> = {
    [options.startTargetName]: {
      command: `expo start`,
      options: { cwd: projectRoot },
      continuous: true,
      readyWhen: getReadyCheckReadyWhen('@nx/expo/ready-check'),
    },
    [options.serveTargetName]: {
      command: `expo start --web`,
      continuous: true,
      options: { cwd: projectRoot, args: ['--clear'] },
      readyWhen: getReadyCheckReadyWhen('@nx/expo/ready-check'),
    },
    [options.runIosTargetName]: {
      command: `expo run:ios`,
      continuous: true,
      options: { cwd: projectRoot },
    },
    [options.runAndroidTargetName]: {
      command: `expo run:android`,
      continuous: true,
      options: { cwd: projectRoot },
    },
    [options.exportTargetName]: {
      command: `expo export`,
      options: { cwd: projectRoot, args: ['--clear'] },
      cache: true,
      dependsOn: [`^${options.exportTargetName}`],
      inputs: getInputs(namedInputs),
      outputs: [getOutputs(projectRoot, 'dist')],
    },
    [options.installTargetName]: {
      command: `expo install`,
      options: { cwd: projectRoot },
      continuous: false,
    },
    [options.prebuildTargetName]: {
      command: `expo prebuild`,
      options: { cwd: projectRoot },
      continuous: false,
    },
    [options.buildTargetName]: {
      command: `eas build`,
      options: { cwd: projectRoot },
      continuous: false,
    },
    [options.submitTargetName]: {
      command: `eas submit`,
      options: { cwd: projectRoot },
    },
  };

  addBuildAndWatchDepsTargets(
    context.workspaceRoot,
    projectRoot,
    targets,
    options,
    pmc
  );

  return targets;
}

function getAppConfig(
  configFilePath: string,
  context: CreateNodesContext
): Promise<any> {
  const resolvedPath = join(context.workspaceRoot, configFilePath);

  return loadConfigFile(resolvedPath);
}

async function filterExpoConfigs(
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
          const packageJson = readJsonFile(
            join(context.workspaceRoot, projectRoot, 'package.json')
          );
          const appConfig = await getAppConfig(configFile, context);
          if (
            !appConfig.expo &&
            !packageJson.dependencies?.['expo'] &&
            !packageJson.devDependencies?.['expo']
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
      externalDependencies: ['expo'],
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
  options: ExpoPluginOptions | undefined
): NormalizedExpoPluginOptions {
  options ??= {};
  return Object.assign(options, {
    startTargetName: options.startTargetName ?? 'start',
    serveTargetName: options.serveTargetName ?? 'serve',
    runIosTargetName: options.runIosTargetName ?? 'run-ios',
    runAndroidTargetName: options.runAndroidTargetName ?? 'run-android',
    exportTargetName: options.exportTargetName ?? 'export',
    prebuildTargetName: options.prebuildTargetName ?? 'prebuild',
    installTargetName: options.installTargetName ?? 'install',
    buildTargetName: options.buildTargetName ?? 'build',
    submitTargetName: options.submitTargetName ?? 'submit',
  });
}
