import {
  createNodesFromFiles,
  joinPathFragments,
  normalizePath,
  readJsonFile,
  detectPackageManager,
  type CreateNodes,
  type CreateNodesContext,
  type TargetConfiguration,
} from '@nx/devkit';
import {
  calculateHashesForCreateNodes,
  getNamedInputs,
  hashObject,
  PluginCache,
  readTsConfigWithoutFiles,
  workspaceDataDirectory,
} from '@nx/devkit/internal';
import { getLockFileName } from '@nx/js';
import { TS_SOLUTION_SETUP_TSCONFIG_INPUT } from '@nx/js/internal';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export interface NestPluginOptions {
  buildTargetName?: string;
  startTargetName?: string;
  /**
   * @deprecated Use `startTargetName` instead.
   */
  serveTargetName?: string;
}

type NestCliConfig = {
  monorepo?: boolean;
  type?: string;
  projects?: Record<string, unknown>;
  compilerOptions?: {
    tsConfigPath?: string;
    builder?: string | { type?: string; options?: { configPath?: string } };
    webpack?: boolean;
    webpackConfigPath?: string;
    assets?: (string | { outDir?: string })[];
  };
};

const nestCliConfigGlob = '**/nest-cli.json';

type NestTargets = Record<string, TargetConfiguration>;

type ResolvedTsConfig = {
  outDir?: string;
  hash: string;
  inputs: string[];
  externalDependencies: string[];
  cacheable: boolean;
};

export const createNodes: CreateNodes<NestPluginOptions> = [
  nestCliConfigGlob,
  async (configFilePaths, options, context) => {
    const normalizedOptions = normalizeOptions(options);
    const optionsHash = hashObject(normalizedOptions);
    const cachePath = join(workspaceDataDirectory, `nest-${optionsHash}.hash`);
    const targetsCache = new PluginCache<NestTargets>(cachePath);
    const packageManager = detectPackageManager(context.workspaceRoot);
    const lockFileName = getLockFileName(packageManager);
    const validConfigFiles = configFilePaths.filter((configFilePath) =>
      checkIfConfigFileShouldBeProject(configFilePath, context)
    );
    const projectRoots = validConfigFiles.map(getProjectRootFromConfigFilePath);

    try {
      const projectHashes = await calculateHashesForCreateNodes(
        projectRoots,
        normalizedOptions,
        context,
        projectRoots.map(() => [lockFileName])
      );

      return await createNodesFromFiles(
        (configFilePath, _, ctx, idx) =>
          createNodesInternal(
            configFilePath,
            normalizedOptions,
            ctx,
            targetsCache,
            projectHashes[idx]
          ),
        validConfigFiles,
        options,
        context
      );
    } finally {
      targetsCache.writeToDisk();
    }
  },
];

export const createNodesV2 = createNodes;

function createNodesInternal(
  configFilePath: string,
  options: ReturnType<typeof normalizeOptions>,
  context: CreateNodesContext,
  targetsCache: PluginCache<NestTargets>,
  hash: string
) {
  const projectRoot = getProjectRootFromConfigFilePath(configFilePath);
  const nestCliConfig = readNestCliConfig(configFilePath, context);
  const tsConfig = readNestTsConfig(
    nestCliConfig,
    projectRoot,
    context.workspaceRoot
  );
  const hashKey = `${hash}:${configFilePath}:${tsConfig.hash}`;

  if (!targetsCache.has(hashKey)) {
    targetsCache.set(
      hashKey,
      buildNestTargets(projectRoot, nestCliConfig, tsConfig, options, context)
    );
  }

  return {
    projects: {
      [projectRoot]: {
        root: projectRoot,
        targets: targetsCache.get(hashKey),
        metadata: {
          technologies: ['nest'],
        },
      },
    },
  };
}

function buildNestTargets(
  projectRoot: string,
  nestCliConfig: NestCliConfig,
  tsConfig: ResolvedTsConfig,
  options: ReturnType<typeof normalizeOptions>,
  context: CreateNodesContext
): Record<string, TargetConfiguration> {
  const namedInputs = getNamedInputs(projectRoot, context);
  const { builder, webpack } = nestCliConfig.compilerOptions ?? {};
  const builderType = webpack
    ? 'webpack'
    : ((typeof builder === 'object' ? builder?.type : builder) ?? 'tsc');
  const outputs = getBuildOutputs(
    nestCliConfig,
    builderType,
    tsConfig.outDir,
    projectRoot,
    context.workspaceRoot
  );

  return {
    [options.buildTargetName]: {
      command: 'nest build',
      options: {
        cwd: projectRoot,
      },
      cache: tsConfig.cacheable && outputs.length > 0,
      dependsOn: [`^${options.buildTargetName}`],
      inputs: [
        ...('production' in namedInputs
          ? ['production', '^production']
          : ['default', '^default']),
        // Other builders load optional tools. Let Nx hash all external
        // dependencies so removing one cannot replay a successful build.
        ...(builderType === 'tsc'
          ? [
              {
                externalDependencies: [
                  '@nestjs/cli',
                  ...tsConfig.externalDependencies,
                ],
              },
            ]
          : []),
        TS_SOLUTION_SETUP_TSCONFIG_INPUT,
        ...tsConfig.inputs,
      ],
      outputs,
      metadata: {
        technologies: ['nest'],
        description: 'Build the Nest project.',
      },
    },
    [options.startTargetName]: {
      command: 'nest start',
      options: {
        cwd: projectRoot,
      },
      continuous: true,
      metadata: {
        technologies: ['nest'],
        description: 'Run the Nest project.',
      },
    },
  };
}

function getBuildOutputs(
  config: NestCliConfig,
  builderType: string,
  outDir: string | undefined,
  projectRoot: string,
  workspaceRoot: string
): string[] {
  const {
    builder,
    webpackConfigPath,
    assets = [],
  } = config.compilerOptions ?? {};
  const root = join(workspaceRoot, projectRoot);
  const bundled = builderType === 'webpack' || builderType === 'rspack';
  // A custom config can change output.path. Never execute it during discovery.
  if (
    bundled &&
    (config.monorepo ||
      config.type === 'library' ||
      Object.keys(config.projects ?? {}).length ||
      (builderType === 'webpack' && webpackConfigPath) ||
      (typeof builder === 'object' && builder?.options?.configPath) ||
      existsSync(join(root, `${builderType}.config.js`)))
  ) {
    return [];
  }

  // Default bundlers write to dist, but the CLI copies assets independently
  // to the TypeScript outDir unless an asset specifies its own destination.
  const compilerOutput = outDir ?? join(root, 'dist');
  const directories = new Set([bundled ? join(root, 'dist') : compilerOutput]);
  for (const asset of assets) {
    directories.add(
      typeof asset === 'object' && asset.outDir
        ? resolve(root, asset.outDir)
        : compilerOutput
    );
  }

  const outputs: string[] = [];
  for (const dir of directories) {
    if (isOutside(workspaceRoot, dir) || !isOutside(dir, root)) {
      return [];
    }
    if (
      [...directories].some((other) => other !== dir && !isOutside(other, dir))
    ) {
      continue;
    }
    outputs.push(
      isOutside(root, dir)
        ? joinPathFragments('{workspaceRoot}', relative(workspaceRoot, dir))
        : joinPathFragments('{projectRoot}', relative(root, dir))
    );
  }
  return outputs;
}

function getProjectRootFromConfigFilePath(configFilePath: string): string {
  return normalizePath(dirname(configFilePath));
}

// The Nest CLI takes the first tsconfig it finds among an explicit
// `tsConfigPath`, a `tsc` builder's `configPath`, and `tsconfig.build.json`
// falling back to `tsconfig.json`. See @nestjs/cli getTscConfigPath.
function resolveTsConfigPath(
  nestCliConfig: NestCliConfig,
  projectRoot: string,
  workspaceRoot: string
): string {
  const { tsConfigPath, builder } = nestCliConfig.compilerOptions ?? {};
  if (tsConfigPath) {
    return tsConfigPath;
  }

  const builderConfigPath =
    typeof builder === 'object' && builder?.type === 'tsc'
      ? builder.options?.configPath
      : undefined;
  if (builderConfigPath) {
    return builderConfigPath;
  }

  return existsSync(join(workspaceRoot, projectRoot, 'tsconfig.build.json'))
    ? 'tsconfig.build.json'
    : 'tsconfig.json';
}

function readNestTsConfig(
  nestCliConfig: NestCliConfig,
  projectRoot: string,
  workspaceRoot: string
): ResolvedTsConfig {
  const tsConfigPath = resolve(
    workspaceRoot,
    projectRoot,
    resolveTsConfigPath(nestCliConfig, projectRoot, workspaceRoot)
  );
  const files: Record<string, string | undefined> = {};
  const inputs = new Set<string>();
  const externalDependencies = new Set<string>();
  let cacheable = true;
  let outDir: string | undefined;

  try {
    // `readFile` compares real paths, so a symlinked workspace root must be
    // resolved too, or every config in it looks like it is outside.
    const realWorkspaceRoot = realpathSync(workspaceRoot);
    const realProjectRoot = realpathSync(join(workspaceRoot, projectRoot));
    // Let TypeScript resolve relative, package and array-form extends. Record
    // the files it reads so both inference and build caches follow that chain.
    outDir = readTsConfigWithoutFiles(tsConfigPath, {
      readFile: (filePath) => {
        const contents = existsSync(filePath)
          ? readFileSync(filePath, 'utf8')
          : undefined;
        files[normalizePath(filePath)] = contents;
        if (contents !== undefined) {
          const actualPath = realpathSync(filePath);
          files[normalizePath(actualPath)] = contents;
          const normalizedPath = normalizePath(actualPath);
          const nodeModulesSegment = '/node_modules/';
          const nodeModulesIndex =
            normalizedPath.lastIndexOf(nodeModulesSegment);
          if (nodeModulesIndex !== -1) {
            const packagePath = normalizedPath.slice(
              nodeModulesIndex + nodeModulesSegment.length
            );
            const parts = packagePath.split('/');
            externalDependencies.add(
              parts[0].startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]
            );
          } else if (isOutside(realWorkspaceRoot, actualPath)) {
            // Nx fileset inputs cannot track files outside the workspace.
            cacheable = false;
          } else if (isOutside(realProjectRoot, actualPath)) {
            inputs.add(
              joinPathFragments(
                '{workspaceRoot}',
                relative(realWorkspaceRoot, actualPath)
              )
            );
          }
        }
        return contents;
      },
    }).options.outDir;
  } catch {
    cacheable = false;
  }

  return {
    outDir,
    hash: hashObject(files),
    inputs: [...inputs].sort(),
    externalDependencies: [...externalDependencies].sort(),
    cacheable,
  };
}

function isOutside(root: string, filePath: string): boolean {
  const path = relative(root, filePath);
  return path === '..' || path.startsWith(`..${sep}`) || isAbsolute(path);
}

function normalizeOptions(options: NestPluginOptions = {}) {
  return {
    buildTargetName: options.buildTargetName ?? 'build',
    startTargetName:
      options.startTargetName ?? options.serveTargetName ?? 'start',
  };
}

function readNestCliConfig(
  configFilePath: string,
  context: CreateNodesContext
): NestCliConfig {
  return readJsonFile(join(context.workspaceRoot, configFilePath));
}

function checkIfConfigFileShouldBeProject(
  configFilePath: string,
  context: CreateNodesContext
) {
  const projectRoot = getProjectRootFromConfigFilePath(configFilePath);
  const absoluteProjectRoot = join(context.workspaceRoot, projectRoot);

  if (!existsSync(absoluteProjectRoot)) {
    return false;
  }

  const siblingFiles = readdirSync(absoluteProjectRoot);

  return (
    siblingFiles.includes('package.json') ||
    siblingFiles.includes('project.json')
  );
}
