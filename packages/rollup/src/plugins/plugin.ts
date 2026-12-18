import {
  AggregateCreateNodesError,
  type CreateNodesContext,
  createNodesFromFiles,
  type CreateNodesResultArray,
  type CreateNodes,
} from '@nx/devkit/create-nodes';
import {
  calculateHashesForCreateNodes,
  getNamedInputs,
} from '@nx/devkit/internals/create-nodes';
import { hashObject } from '@nx/devkit/internals/hash';
import { getLockFileName } from '@nx/devkit/internals/lock-file-name';
import {
  PluginCache,
  workspaceDataDirectory,
} from '@nx/devkit/internals/plugin-cache';
import {
  detectPackageManager,
  getPackageManagerCommand,
} from '@nx/devkit/package-manager';
import { joinPathFragments } from '@nx/devkit/path';
import type { TargetConfiguration } from '@nx/devkit/project-configuration';
import { addBuildAndWatchDepsTargets } from '@nx/js/internals/build-and-watch-deps';
import {
  isUsingTsSolutionSetup,
  TS_SOLUTION_SETUP_TSCONFIG_INPUT,
} from '@nx/js/internals/ts-solution';
import { basename, dirname, join } from 'path';
import { readdirSync } from 'fs';
import { type RollupOptions } from 'rollup';

export interface RollupPluginOptions {
  buildTargetName?: string;
  buildDepsTargetName?: string;
  watchDepsTargetName?: string;
}

type RollupTargets = Record<string, TargetConfiguration>;

const rollupConfigGlob = '**/rollup.config.{js,cjs,mjs,ts,cts,mts}';

export const createNodes: CreateNodes<RollupPluginOptions> = [
  rollupConfigGlob,
  async (configFilePaths, options, context) => {
    const normalizedOptions = normalizeOptions(options);
    const optionsHash = hashObject(normalizedOptions);
    const cachePath = join(
      workspaceDataDirectory,
      `rollup-${optionsHash}.hash`
    );
    const targetsCache = new PluginCache<RollupTargets>(cachePath);
    const isTsSolutionSetup = isUsingTsSolutionSetup();
    const packageManager = detectPackageManager(context.workspaceRoot);
    const pmc = getPackageManagerCommand(packageManager);
    const lockFileName = getLockFileName(packageManager);

    try {
      const { entries, preErrors } = await filterRollupConfigs(
        configFilePaths,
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
              isTsSolutionSetup,
              pmc,
              projectHashes[idx]
            ),
          entries.map((e) => e.configFile),
          normalizedOptions,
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
  configFilePath: string,
  options: Required<RollupPluginOptions>,
  context: CreateNodesContext,
  targetsCache: PluginCache<RollupTargets>,
  isTsSolutionSetup: boolean,
  pmc: ReturnType<typeof getPackageManagerCommand>,
  hash: string
) {
  const projectRoot = dirname(configFilePath);

  if (!targetsCache.has(hash)) {
    targetsCache.set(
      hash,
      await buildRollupTarget(
        configFilePath,
        projectRoot,
        options,
        context,
        isTsSolutionSetup,
        pmc
      )
    );
  }

  return {
    projects: {
      [projectRoot]: {
        root: projectRoot,
        targets: targetsCache.get(hash),
      },
    },
  };
}

async function buildRollupTarget(
  configFilePath: string,
  projectRoot: string,
  options: Required<RollupPluginOptions>,
  context: CreateNodesContext,
  isTsSolutionSetup: boolean,
  pmc: ReturnType<typeof getPackageManagerCommand>
): Promise<Record<string, TargetConfiguration>> {
  let loadConfigFile: (
    path: string,
    commandOptions: unknown,
    watchMode: boolean
  ) => Promise<{ options: RollupOptions[] }>;

  try {
    // Try to load the workspace version of rollup first (it should already exist).
    // Using the workspace rollup ensures that the config file is compatible with the `loadConfigFile` function.
    // e.g. rollup@2 supports having `require` calls in rollup config, but rollup@4 does not.
    const m = require(
      require.resolve('rollup/loadConfigFile', {
        paths: [dirname(configFilePath)],
      })
    );
    // Rollup 2 has this has default export, but it is named in 3 and 4.
    // See: https://www.unpkg.com/browse/rollup@2.79.1/dist/loadConfigFile.js
    loadConfigFile = typeof m === 'function' ? m : m.loadConfigFile;
  } catch {
    // Fallback to our own if needed.
    loadConfigFile = require('rollup/loadConfigFile').loadConfigFile;
  }

  const isTsConfig = configFilePath.endsWith('ts');
  const tsConfigPlugin = '@rollup/plugin-typescript';
  const namedInputs = getNamedInputs(projectRoot, context);
  const rollupConfig = (
    (await loadConfigFile(
      joinPathFragments(context.workspaceRoot, configFilePath),
      isTsConfig ? { configPlugin: tsConfigPlugin } : {},
      true // Enable watch mode so that rollup properly reloads config files without reusing a cached version
    )) as { options: RollupOptions[] }
  ).options;
  const outputs = getOutputs(rollupConfig, projectRoot);

  const targets: Record<string, TargetConfiguration> = {};
  targets[options.buildTargetName] = {
    command: `rollup -c ${basename(configFilePath)}${
      isTsConfig
        ? ` --configPlugin typescript={tsconfig:\\'tsconfig.lib.json\\'}`
        : ''
    }`,
    options: { cwd: projectRoot },
    cache: true,
    dependsOn: [`^${options.buildTargetName}`],
    inputs: [
      ...('production' in namedInputs
        ? ['production', '^production']
        : ['default', '^default']),
      { externalDependencies: ['rollup'] },
      TS_SOLUTION_SETUP_TSCONFIG_INPUT,
      // A dependency consumed as built is read from its build's outputs.
      { dependentTasksOutputFiles: '**/*', transitive: true },
    ],
    outputs,
    metadata: {
      technologies: ['rollup'],
      description: 'Run Rollup',
      help: {
        command: `${pmc.exec} rollup --help`,
        example: {
          options: {
            sourcemap: true,
            watch: true,
          },
        },
      },
    },
  };

  if (isTsSolutionSetup) {
    targets[options.buildTargetName].syncGenerators = [
      '@nx/js:typescript-sync',
    ];
  }

  addBuildAndWatchDepsTargets(
    context.workspaceRoot,
    projectRoot,
    targets,
    options,
    pmc
  );

  return targets;
}

function getOutputs(
  rollupConfigs: RollupOptions[],
  projectRoot: string
): string[] {
  const outputs = new Set<string>();
  for (const rollupConfig of rollupConfigs) {
    if (rollupConfig.output) {
      const rollupConfigOutputs = [];
      if (Array.isArray(rollupConfig.output)) {
        rollupConfigOutputs.push(...rollupConfig.output);
      } else {
        rollupConfigOutputs.push(rollupConfig.output);
      }

      for (const output of rollupConfigOutputs) {
        const outputPathFromConfig = output.dir
          ? output.dir
          : output.file
            ? dirname(output.file)
            : 'dist';
        const outputPath =
          projectRoot === '.'
            ? joinPathFragments(`{workspaceRoot}`, outputPathFromConfig)
            : joinPathFragments(
                `{workspaceRoot}`,
                projectRoot,
                outputPathFromConfig
              );
        outputs.add(outputPath);
      }
    }
  }
  return Array.from(outputs);
}

interface RollupEntry {
  configFile: string;
  projectRoot: string;
}

async function filterRollupConfigs(
  configFiles: readonly string[],
  context: CreateNodesContext
): Promise<{
  entries: RollupEntry[];
  preErrors: Array<[string, Error]>;
}> {
  const preErrors: Array<[string, Error]> = [];
  const candidates = await Promise.all(
    configFiles.map(async (configFile): Promise<RollupEntry | null> => {
      try {
        const projectRoot = dirname(configFile);
        const siblingFiles = readdirSync(
          join(context.workspaceRoot, projectRoot)
        );
        if (
          !siblingFiles.includes('package.json') &&
          !siblingFiles.includes('project.json')
        ) {
          return null;
        }
        return { configFile, projectRoot };
      } catch (e) {
        preErrors.push([configFile, e as Error]);
        return null;
      }
    })
  );
  return {
    entries: candidates.filter((c): c is RollupEntry => c !== null),
    preErrors,
  };
}

function normalizeOptions(
  options: RollupPluginOptions | undefined
): Required<RollupPluginOptions> {
  return {
    buildTargetName: options?.buildTargetName ?? 'build',
    buildDepsTargetName: options?.buildDepsTargetName ?? 'build-deps',
    watchDepsTargetName: options?.watchDepsTargetName ?? 'watch-deps',
  };
}
