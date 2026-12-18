import { warnRemixDeprecation } from '../utils/deprecation';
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
import {
  detectPackageManager,
  getPackageManagerCommand,
} from '@nx/devkit/package-manager';
import { joinPathFragments } from '@nx/devkit/path';
import type {
  ProjectConfiguration,
  TargetConfiguration,
} from '@nx/devkit/project-configuration';
import { addBuildAndWatchDepsTargets } from '@nx/js/internals/build-and-watch-deps';
import { isUsingTsSolutionSetup as _isUsingTsSolutionSetup } from '@nx/js/internals/ts-solution';
import { type AppConfig } from '@remix-run/dev';
import { dirname, join } from 'path';
import { readdirSync, readFileSync } from 'fs';
import { loadViteDynamicImport } from '../utils/executor-utils';
export interface RemixPluginOptions {
  buildTargetName?: string;
  devTargetName?: string;
  startTargetName?: string;
  buildDepsTargetName?: string;
  watchDepsTargetName?: string;
  serveStaticTargetName?: string;
}

type NormalizedRemixPluginOptions = RemixPluginOptions &
  Required<
    Pick<
      RemixPluginOptions,
      | 'buildTargetName'
      | 'devTargetName'
      | 'startTargetName'
      | 'serveStaticTargetName'
    >
  >;

type RemixTargets = Pick<ProjectConfiguration, 'targets' | 'metadata'>;

const remixConfigGlob = '**/{remix,vite}.config.{js,cjs,mjs,ts,cts,mts}';

/**
 * @deprecated Migrate to React Router with `@nx/react`. This will be removed in Nx 25.
 */
export const createNodes: CreateNodes<RemixPluginOptions> = [
  remixConfigGlob,
  async (configFilePaths, options, context) => {
    warnRemixDeprecation();
    const optionsHash = hashObject(options);
    const cachePath = join(workspaceDataDirectory, `remix-${optionsHash}.hash`);
    const targetsCache = new PluginCache<RemixTargets>(cachePath);
    const packageManager = detectPackageManager(context.workspaceRoot);
    const pmc = getPackageManagerCommand(packageManager);
    const lockFileName = getLockFileName(packageManager);
    const isUsingTsSolutionSetup = _isUsingTsSolutionSetup();
    const normalizedOptions = normalizeOptions(options);

    try {
      const { entries, preErrors } = await filterRemixConfigs(
        configFilePaths,
        context
      );

      const projectHashes = await calculateHashesForCreateNodes(
        entries.map((e) => e.projectRoot),
        { ...normalizedOptions, isUsingTsSolutionSetup },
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
              isUsingTsSolutionSetup,
              pmc,
              entries[idx].remixCompiler,
              projectHashes[idx] + configFile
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

/**
 * @deprecated Migrate to React Router with `@nx/react`. This will be removed in Nx 25.
 */
export const createNodesV2 = createNodes;

async function createNodesInternal(
  configFilePath: string,
  options: NormalizedRemixPluginOptions,
  context: CreateNodesContext,
  targetsCache: PluginCache<RemixTargets>,
  isUsingTsSolutionSetup: boolean,
  pmc: ReturnType<typeof getPackageManagerCommand>,
  remixCompiler: RemixCompiler,
  hash: string
) {
  const projectRoot = dirname(configFilePath);

  let cached = targetsCache.get(hash);
  if (!cached) {
    cached = await buildRemixTargets(
      configFilePath,
      projectRoot,
      options,
      context,
      remixCompiler,
      isUsingTsSolutionSetup,
      pmc
    );
    targetsCache.set(hash, cached);
  }

  const { targets, metadata } = cached;

  const project: ProjectConfiguration = {
    root: projectRoot,
    targets,
    metadata,
  };

  return {
    projects: {
      [projectRoot]: project,
    },
  };
}

async function buildRemixTargets(
  configFilePath: string,
  projectRoot: string,
  options: NormalizedRemixPluginOptions,
  context: CreateNodesContext,
  remixCompiler: RemixCompiler,
  isUsingTsSolutionSetup: boolean,
  pmc: ReturnType<typeof getPackageManagerCommand>
) {
  const namedInputs = getNamedInputs(projectRoot, context);
  const { buildDirectory, assetsBuildDirectory, serverBuildPath } =
    await getBuildPaths(configFilePath, context.workspaceRoot, remixCompiler);

  const targets: Record<string, TargetConfiguration> = {};
  targets[options.buildTargetName] = buildTarget(
    options.buildTargetName,
    projectRoot,
    buildDirectory,
    assetsBuildDirectory,
    namedInputs,
    remixCompiler,
    isUsingTsSolutionSetup
  );
  targets[options.devTargetName] = devTarget(
    projectRoot,
    remixCompiler,
    namedInputs,
    isUsingTsSolutionSetup
  );
  targets[options.startTargetName] = startTarget(
    projectRoot,
    serverBuildPath,
    options.buildTargetName,
    remixCompiler,
    namedInputs,
    isUsingTsSolutionSetup
  );
  targets[options.serveStaticTargetName] = startTarget(
    projectRoot,
    serverBuildPath,
    options.buildTargetName,
    remixCompiler,
    namedInputs,
    isUsingTsSolutionSetup
  );
  addBuildAndWatchDepsTargets(
    context.workspaceRoot,
    projectRoot,
    targets,
    options,
    pmc
  );

  return { targets, metadata: {} };
}

function buildTarget(
  buildTargetName: string,
  projectRoot: string,
  buildDirectory: string,
  assetsBuildDirectory: string,
  namedInputs: { [inputName: string]: any[] },
  remixCompiler: RemixCompiler,
  isUsingTsSolutionSetup: boolean
): TargetConfiguration {
  const serverBuildOutputPath =
    projectRoot === '.'
      ? joinPathFragments(`{workspaceRoot}`, buildDirectory)
      : joinPathFragments(`{workspaceRoot}`, projectRoot, buildDirectory);

  const assetsBuildOutputPath =
    projectRoot === '.'
      ? joinPathFragments(`{workspaceRoot}`, assetsBuildDirectory)
      : joinPathFragments(`{workspaceRoot}`, projectRoot, assetsBuildDirectory);

  const outputs =
    remixCompiler === RemixCompiler.IsVte
      ? [
          projectRoot === '.'
            ? joinPathFragments(`{workspaceRoot}`, buildDirectory)
            : joinPathFragments(`{workspaceRoot}`, projectRoot, buildDirectory),
        ]
      : [serverBuildOutputPath, assetsBuildOutputPath];

  const buildTarget: TargetConfiguration = {
    cache: true,
    dependsOn: [`^${buildTargetName}`],
    inputs: buildInputs(namedInputs),
    outputs,
    command:
      remixCompiler === RemixCompiler.IsVte
        ? 'remix vite:build'
        : 'remix build',
    options: { cwd: projectRoot },
  };

  if (isUsingTsSolutionSetup) {
    buildTarget.syncGenerators = ['@nx/js:typescript-sync'];
  }

  return buildTarget;
}

function buildInputs(namedInputs: {
  [inputName: string]: any[];
}): TargetConfiguration['inputs'] {
  return [
    ...('production' in namedInputs
      ? ['production', '^production']
      : ['default', '^default']),
    { externalDependencies: ['@remix-run/dev'] },
  ];
}

function devTarget(
  projectRoot: string,
  remixCompiler: RemixCompiler,
  namedInputs: { [inputName: string]: any[] },
  isUsingTsSolutionSetup: boolean
): TargetConfiguration {
  const devTarget: TargetConfiguration = {
    continuous: true,
    inputs: buildInputs(namedInputs),
    command:
      remixCompiler === RemixCompiler.IsVte
        ? 'remix vite:dev'
        : 'remix dev --manual',
    options: { cwd: projectRoot },
  };

  if (isUsingTsSolutionSetup) {
    devTarget.syncGenerators = ['@nx/js:typescript-sync'];
  }

  return devTarget;
}

function startTarget(
  projectRoot: string,
  serverBuildPath: string,
  buildTargetName: string,
  remixCompiler: RemixCompiler,
  namedInputs: { [inputName: string]: any[] },
  isUsingTsSolutionSetup: boolean
): TargetConfiguration {
  let serverPath = serverBuildPath;
  if (remixCompiler === RemixCompiler.IsVte) {
    if (serverBuildPath === 'build') {
      serverPath = `${serverBuildPath}/server/index.js`;
    }
  }

  const startTarget: TargetConfiguration = {
    dependsOn: [buildTargetName],
    continuous: true,
    inputs: buildInputs(namedInputs),
    command: `remix-serve ${serverPath}`,
    options: {
      cwd: projectRoot,
    },
  };

  if (isUsingTsSolutionSetup) {
    startTarget.syncGenerators = ['@nx/js:typescript-sync'];
  }

  return startTarget;
}

async function getBuildPaths(
  configFilePath: string,
  workspaceRoot: string,
  remixCompiler: RemixCompiler
): Promise<{
  buildDirectory: string;
  assetsBuildDirectory: string;
  serverBuildPath: string;
}> {
  const configPath = join(workspaceRoot, configFilePath);
  if (remixCompiler === RemixCompiler.IsClassic) {
    let appConfig = await loadConfigFile<AppConfig>(configPath);
    return {
      buildDirectory: 'build',
      serverBuildPath: appConfig.serverBuildPath ?? 'build/index.js',
      assetsBuildDirectory: appConfig.assetsBuildDirectory ?? 'public/build',
    };
  } else {
    // Workaround for the `build$3 is not a function` error that we sometimes see in agents.
    // This should be removed later once we address the issue properly
    try {
      const importEsbuild = () => new Function('return import("esbuild")')();
      await importEsbuild();
    } catch {
      // do nothing
    }
    const { resolveConfig } = await loadViteDynamicImport();
    const viteBuildConfig = (await resolveConfig(
      {
        configFile: configPath,
        mode: 'development',
      },
      'build'
    )) as any;

    return {
      buildDirectory: viteBuildConfig.build?.outDir ?? 'build',
      serverBuildPath: viteBuildConfig.build?.outDir
        ? join(
            dirname(viteBuildConfig.build?.outDir),
            `server/${viteBuildConfig.__remixPluginContext?.remixConfig.serverBuildFile}`
          )
        : 'build',
      assetsBuildDirectory: 'build/client',
    };
  }
}

function normalizeOptions(
  options: RemixPluginOptions | undefined
): NormalizedRemixPluginOptions {
  options ??= {};
  return Object.assign(options, {
    buildTargetName: options.buildTargetName ?? 'build',
    devTargetName: options.devTargetName ?? 'dev',
    startTargetName: options.startTargetName ?? 'start',
    serveStaticTargetName: options.serveStaticTargetName ?? 'serve-static',
  });
}

function determineIsRemixVite(configFilePath: string, workspaceRoot: string) {
  if (configFilePath.includes('remix.config')) {
    return RemixCompiler.IsClassic;
  }

  const VITE_PLUGIN_REGEX = /vitePlugin\(\s*(.|\n)*?\s*\)/;
  const REMIX_PLUGIN_REGEX = /remix\(\s*(.|\n)*?\s*\)/;

  const fileContents = readFileSync(
    join(workspaceRoot, configFilePath),
    'utf8'
  );
  if (
    fileContents.includes('@remix-run/dev') &&
    (VITE_PLUGIN_REGEX.test(fileContents) ||
      REMIX_PLUGIN_REGEX.test(fileContents))
  ) {
    return RemixCompiler.IsVte;
  } else {
    return RemixCompiler.IsNotRemix;
  }
}

enum RemixCompiler {
  IsClassic = 1,
  IsVte = 2,
  IsNotRemix = 3,
}

interface RemixEntry {
  configFile: string;
  projectRoot: string;
  remixCompiler: RemixCompiler;
}

async function filterRemixConfigs(
  configFilePaths: readonly string[],
  context: CreateNodesContext
): Promise<{
  entries: RemixEntry[];
  preErrors: Array<[string, Error]>;
}> {
  const preErrors: Array<[string, Error]> = [];
  const candidates = await Promise.all(
    configFilePaths.map(async (configFile): Promise<RemixEntry | null> => {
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
        const remixCompiler = determineIsRemixVite(
          configFile,
          context.workspaceRoot
        );
        if (remixCompiler === RemixCompiler.IsNotRemix) {
          return null;
        }
        return { configFile, projectRoot, remixCompiler };
      } catch (e) {
        preErrors.push([configFile, e as Error]);
        return null;
      }
    })
  );
  return {
    entries: candidates.filter((c): c is RemixEntry => c !== null),
    preErrors,
  };
}
