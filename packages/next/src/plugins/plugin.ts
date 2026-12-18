import {
  AggregateCreateNodesError,
  type CreateNodesContext,
  createNodesFromFiles,
  type CreateNodesResultArray,
  type CreateNodes,
} from '@nx/devkit/create-nodes';
import { loadConfigFile } from '@nx/devkit/internals/config-files';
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
import { getReadyCheckReadyWhen } from '@nx/devkit/internals/ready-when';
import type { NxJsonConfiguration } from '@nx/devkit/nx-json';
import {
  detectPackageManager,
  getPackageManagerCommand,
} from '@nx/devkit/package-manager';
import type { TargetConfiguration } from '@nx/devkit/project-configuration';
import { addBuildAndWatchDepsTargets } from '@nx/js/internals/build-and-watch-deps';
import { isUsingTsSolutionSetup } from '@nx/js/internals/ts-solution';
import type { NextConfig } from 'next';
import type { NextConfigFn } from '../utils/config';
import { readdirSync } from 'fs';
import { dirname, join } from 'path';

export interface NextPluginOptions {
  buildTargetName?: string;
  devTargetName?: string;
  startTargetName?: string;
  /**
   * @deprecated Use `startTargetName` instead.
   */
  serveStaticTargetName?: string;
  buildDepsTargetName?: string;
  watchDepsTargetName?: string;
}

const nextConfigBlob = '**/next.config.{ts,js,cjs,mjs}';

// Next.js takes its port and hostname from the CLI and env, not from its
// config, so the check gets no config file
const readyWhen = getReadyCheckReadyWhen('@nx/next/ready-check');

type NormalizedNextPluginOptions = NextPluginOptions &
  Required<
    Pick<
      NextPluginOptions,
      | 'buildTargetName'
      | 'devTargetName'
      | 'startTargetName'
      | 'serveStaticTargetName'
    >
  >;

type NextTargets = Record<string, TargetConfiguration<NextPluginOptions>>;

export const createNodes: CreateNodes<NextPluginOptions> = [
  nextConfigBlob,
  async (configFiles, options, context) => {
    const optionsHash = hashObject(options);
    const cachePath = join(workspaceDataDirectory, `next-${optionsHash}.json`);
    const targetsCache = new PluginCache<NextTargets>(cachePath);
    const isTsSolutionSetup = isUsingTsSolutionSetup();
    const packageManager = detectPackageManager(context.workspaceRoot);
    const pmc = getPackageManagerCommand(packageManager);
    const lockFileName = getLockFileName(packageManager);
    const normalizedOptions = normalizeOptions(options);
    const typecheckTargetName = isTsSolutionSetup
      ? getTypecheckTargetName(context.nxJsonConfiguration)
      : false;

    try {
      const { entries, preErrors } = await filterNextConfigs(
        configFiles,
        context
      );

      const projectHashes = await calculateHashesForCreateNodes(
        entries.map((e) => e.projectRoot),
        { ...normalizedOptions, typecheckTargetName },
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
              typecheckTargetName,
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
  configFilePath: string,
  options: NormalizedNextPluginOptions,
  context: CreateNodesContext,
  targetsCache: PluginCache<NextTargets>,
  isTsSolutionSetup: boolean,
  typecheckTargetName: string | false,
  pmc: ReturnType<typeof getPackageManagerCommand>,
  hash: string
) {
  const projectRoot = dirname(configFilePath);

  if (!targetsCache.has(hash)) {
    targetsCache.set(
      hash,
      await buildNextTargets(
        configFilePath,
        projectRoot,
        options,
        context,
        isTsSolutionSetup,
        typecheckTargetName,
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

async function buildNextTargets(
  nextConfigPath: string,
  projectRoot: string,
  options: NormalizedNextPluginOptions,
  context: CreateNodesContext,
  isTsSolutionSetup: boolean,
  typecheckTargetName: string | false,
  pmc: ReturnType<typeof getPackageManagerCommand>
) {
  const nextConfig = await getNextConfig(nextConfigPath, context);
  const namedInputs = getNamedInputs(projectRoot, context);

  const targets: Record<string, TargetConfiguration> = {};

  targets[options.buildTargetName] = await getBuildTargetConfig(
    namedInputs,
    projectRoot,
    nextConfig,
    isTsSolutionSetup,
    typecheckTargetName
  );

  targets[options.devTargetName] = getDevTargetConfig(
    namedInputs,
    projectRoot,
    isTsSolutionSetup
  );

  const startTarget = getStartTargetConfig(namedInputs, options, projectRoot);

  targets[options.startTargetName] = startTarget;

  targets[options.serveStaticTargetName] = startTarget;

  addBuildAndWatchDepsTargets(
    context.workspaceRoot,
    projectRoot,
    targets,
    options,
    pmc
  );

  return targets;
}

async function getBuildTargetConfig(
  namedInputs: { [inputName: string]: any[] },
  projectRoot: string,
  nextConfig: any,
  isTsSolutionSetup: boolean,
  typecheckTargetName: string | false
) {
  const nextOutputPath = await getOutputs(projectRoot, nextConfig);
  // Set output path here so that `withNx` can pick it up.
  const dependsOn = ['^build'];
  const targetConfig: TargetConfiguration = {
    command: `next build`,
    options: {
      cwd: projectRoot,
    },
    dependsOn,
    cache: true,
    inputs: getInputs(namedInputs),
    outputs: [`${nextOutputPath}/!(cache)/**/*`, `${nextOutputPath}/!(cache)`],
  };

  // v14/v15/v16 all emit the same `next build` inferred target shape - no per-major branch needed.
  // The tty=false is not version-specific: Next.js exits 0 on SIGINT regardless of major
  // (https://github.com/vercel/next.js/issues/62906). Turbopack-default-on (v16+) and other
  // bundler differences live at the executor / runtime layer, not here.
  targetConfig.options.tty = false;

  if (isTsSolutionSetup) {
    // `next build` type-checks against dependency declarations, which the
    // dependencies' typecheck targets emit in TS solution setups.
    if (typecheckTargetName) {
      dependsOn.push(`^${typecheckTargetName}`);
    }
    targetConfig.syncGenerators = ['@nx/js:typescript-sync'];
  }

  return targetConfig;
}

function getTypecheckTargetName(
  nxJson: NxJsonConfiguration | undefined
): string | false {
  const registration = nxJson?.plugins?.find(
    (p) => (typeof p === 'string' ? p : p.plugin) === '@nx/js/typescript'
  );
  const typecheck =
    typeof registration === 'object'
      ? (
          registration.options as {
            typecheck?: boolean | { targetName?: string };
          }
        )?.typecheck
      : undefined;
  if (typecheck === false) {
    return false;
  }
  return (typeof typecheck === 'object' && typecheck.targetName) || 'typecheck';
}

function getDevTargetConfig(
  namedInputs: { [inputName: string]: any[] },
  projectRoot: string,
  isTsSolutionSetup: boolean
) {
  const targetConfig: TargetConfiguration = {
    continuous: true,
    command: `next dev`,
    options: {
      cwd: projectRoot,
    },
    inputs: getInputs(namedInputs),
    readyWhen,
  };

  if (isTsSolutionSetup) {
    targetConfig.syncGenerators = ['@nx/js:typescript-sync'];
  }

  return targetConfig;
}

function getStartTargetConfig(
  namedInputs: { [inputName: string]: any[] },
  options: NormalizedNextPluginOptions,
  projectRoot: string
) {
  const targetConfig: TargetConfiguration = {
    continuous: true,
    command: `next start`,
    options: {
      cwd: projectRoot,
    },
    dependsOn: [options.buildTargetName],
    inputs: getInputs(namedInputs),
    readyWhen,
  };

  return targetConfig;
}

async function getOutputs(
  projectRoot: string,
  nextConfig: NextConfig | NextConfigFn
) {
  const { PHASE_PRODUCTION_BUILD } = require('next/constants');
  let resolvedConfig: Pick<NextConfig, 'distDir' | 'output'> | undefined;

  if (typeof nextConfig === 'function') {
    // Works for both async and sync functions.
    resolvedConfig = await Promise.resolve(
      nextConfig(PHASE_PRODUCTION_BUILD, { defaultConfig: {} })
    );
  } else if (typeof nextConfig === 'object') {
    resolvedConfig = nextConfig;
  }

  // Mirrors Next.js' own `hasCustomExportOutput` check. With `output: 'export'`,
  // `next build` treats a custom `distDir` as the export directory and falls back
  // to `out` otherwise, reusing `.next` internally for intermediate artifacts.
  let dir: string;
  if (resolvedConfig?.output === 'export') {
    dir =
      resolvedConfig.distDir && resolvedConfig.distDir !== '.next'
        ? resolvedConfig.distDir
        : 'out';
  } else {
    dir = resolvedConfig?.distDir || '.next';
  }

  if (projectRoot === '.') {
    return `{projectRoot}/${dir}`;
  } else {
    return `{workspaceRoot}/${projectRoot}/${dir}`;
  }
}

function getNextConfig(
  configFilePath: string,
  context: CreateNodesContext
): Promise<any> {
  const resolvedPath = join(context.workspaceRoot, configFilePath);

  return loadConfigFile(resolvedPath);
}

interface NextEntry {
  configFile: string;
  projectRoot: string;
}

async function filterNextConfigs(
  configFiles: readonly string[],
  context: CreateNodesContext
): Promise<{
  entries: NextEntry[];
  preErrors: Array<[string, Error]>;
}> {
  const preErrors: Array<[string, Error]> = [];
  const candidates = await Promise.all(
    configFiles.map(async (configFile): Promise<NextEntry | null> => {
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
    entries: candidates.filter((c): c is NextEntry => c !== null),
    preErrors,
  };
}

function normalizeOptions(
  options: NextPluginOptions | undefined
): NormalizedNextPluginOptions {
  options ??= {};
  return Object.assign(options, {
    buildTargetName: options.buildTargetName ?? 'build',
    devTargetName: options.devTargetName ?? 'dev',
    startTargetName: options.startTargetName ?? 'start',
    serveStaticTargetName: options.serveStaticTargetName ?? 'serve-static',
  });
}

function getInputs(
  namedInputs: NonNullable<NxJsonConfiguration['namedInputs']>
): TargetConfiguration['inputs'] {
  return [
    ...('production' in namedInputs
      ? ['default', '^default']
      : ['default', '^default']),
    {
      externalDependencies: ['next'],
    },
    {
      dependentTasksOutputFiles: '**/*.d.ts',
      transitive: true,
    },
  ];
}
