import {
  createNodesFromFiles,
  joinPathFragments,
  normalizePath,
  readJsonFile,
  detectPackageManager,
  type CreateNodes,
  type CreateNodesContext,
  type NxJsonConfiguration,
  type TargetConfiguration,
} from '@nx/devkit';
import {
  calculateHashesForCreateNodes,
  getNamedInputs,
  hashObject,
  PluginCache,
  workspaceDataDirectory,
} from '@nx/devkit/internal';
import { getLockFileName, readTsConfig } from '@nx/js';
import { TS_SOLUTION_SETUP_TSCONFIG_INPUT } from '@nx/js/internal';
import { existsSync, readdirSync, realpathSync } from 'node:fs';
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
  compilerOptions?: {
    tsConfigPath?: string;
    builder?: string | { type?: string; options?: { configPath?: string } };
    webpack?: boolean;
  };
};

const nestCliConfigGlob = '**/nest-cli.json';

type NestTargets = Record<string, TargetConfiguration<NestPluginOptions>>;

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
    const optionsHash = hashObject(options);
    const cachePath = join(workspaceDataDirectory, `nest-${optionsHash}.hash`);
    const targetsCache = new PluginCache<NestTargets>(cachePath);
    const normalizedOptions = normalizeOptions(options);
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
  options: NestPluginOptions,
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
  options: NestPluginOptions,
  context: CreateNodesContext
): Record<string, TargetConfiguration> {
  const namedInputs = getNamedInputs(projectRoot, context);
  const buildOutputs = usesBundler(nestCliConfig)
    ? joinPathFragments('{projectRoot}', 'dist')
    : normalizeOutputPath(tsConfig.outDir, projectRoot, context.workspaceRoot);

  return {
    [options.buildTargetName]: {
      command: 'nest build',
      options: {
        cwd: projectRoot,
      },
      cache: tsConfig.cacheable,
      dependsOn: [`^${options.buildTargetName}`],
      inputs: getBuildInputs(namedInputs, tsConfig),
      outputs: buildOutputs ? [buildOutputs] : [],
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

function getBuildInputs(
  namedInputs: NxJsonConfiguration['namedInputs'],
  tsConfig: ResolvedTsConfig
): TargetConfiguration['inputs'] {
  return [
    ...('production' in namedInputs
      ? ['production', '^production']
      : ['default', '^default']),
    {
      externalDependencies: ['@nestjs/cli', ...tsConfig.externalDependencies],
    },
    TS_SOLUTION_SETUP_TSCONFIG_INPUT,
    ...tsConfig.inputs,
  ];
}

// The Nest CLI never sets `output.path` for webpack or rspack, so both write
// to their own default, `dist` in the project root, whatever `outDir` says.
function usesBundler(nestCliConfig: NestCliConfig): boolean {
  const { builder, webpack } = nestCliConfig.compilerOptions ?? {};
  const builderType = typeof builder === 'object' ? builder?.type : builder;
  return (
    webpack === true || builderType === 'webpack' || builderType === 'rspack'
  );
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
    const { sys }: typeof import('typescript') = require('typescript');
    // `readFile` compares real paths, so a symlinked workspace root must be
    // resolved too, or every config in it looks like it is outside.
    const realWorkspaceRoot = realpathSync(workspaceRoot);
    const realProjectRoot = realpathSync(join(workspaceRoot, projectRoot));
    // Let TypeScript resolve relative, package and array-form extends. Record
    // the files it reads so both inference and build caches follow that chain.
    outDir = readTsConfig(tsConfigPath, {
      ...sys,
      readDirectory: () => [],
      readFile: (filePath) => {
        const contents = sys.readFile(filePath);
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
  } catch {}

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

// `readTsConfig` always resolves `outDir` to an absolute path, so the output
// is expressed against whichever of the two roots actually contains it.
function normalizeOutputPath(
  outDir: string | undefined,
  projectRoot: string,
  workspaceRoot: string
): string {
  if (!outDir) {
    return joinPathFragments('{projectRoot}', 'dist');
  }

  const fromProjectRoot = relative(join(workspaceRoot, projectRoot), outDir);
  if (fromProjectRoot && !fromProjectRoot.startsWith('..')) {
    return joinPathFragments('{projectRoot}', fromProjectRoot);
  }

  return joinPathFragments('{workspaceRoot}', relative(workspaceRoot, outDir));
}

function normalizeOptions(options: NestPluginOptions): NestPluginOptions {
  options ??= {};
  options.buildTargetName ??= 'build';
  options.startTargetName ??= options.serveTargetName ?? 'start';
  return options;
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
