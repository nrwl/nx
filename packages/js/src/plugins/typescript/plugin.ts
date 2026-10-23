import {
  FsTree,
  getCatalogManager,
  getNamedInputs,
  hashFile,
  hashObject,
  getLockFileName,
  workspaceDataDirectory,
  getNxRequirePaths,
  readLockFileSnapshot,
  type PackageJson,
} from '@nx/devkit/internal';
import {
  escapeGlob,
  createNodesFromFiles,
  detectPackageManager,
  getPackageManagerCommand,
  joinPathFragments,
  normalizePath,
  readJsonFile,
  writeJsonFile,
  type CreateNodesContext,
  type CreateNodes,
  type NxJsonConfiguration,
  type ProjectConfiguration,
  type TargetConfiguration,
  hashArray,
} from '@nx/devkit';
import {
  existsSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
} from 'node:fs';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  normalize,
  relative,
  resolve,
} from 'node:path';
import picomatch = require('picomatch');
import type { Extension, ParsedCommandLine, System } from 'typescript';
import {
  addBuildAndWatchDepsTargets,
  isValidPackageJsonBuildConfig,
  type ExtendedConfigFile,
  type ParsedTsconfigData,
} from './util';
import {
  createTypecheckTarget,
  getTsConfigArg,
  isShellSafeTsConfigName,
  selectTypecheckTsConfig,
} from './typecheck-target';
import { buildTypechecksProject } from './build-typechecks';
import { isUsingTsSolutionSetup as _isUsingTsSolutionSetup } from '../../utils/typescript/ts-solution-setup';

export interface TscPluginOptions {
  compiler?: 'tsc' | 'tsgo';
  typecheck?:
    | boolean
    | {
        targetName?: string;
        configName?: string;
      };
  build?:
    | boolean
    | {
        targetName?: string;
        configName?: string;
        buildDepsName?: string;
        watchDepsName?: string;
        skipBuildCheck?: boolean;
      };
  verboseOutput?: boolean;
}

interface NormalizedPluginOptions {
  compiler: 'tsc' | 'tsgo';
  typecheck:
    | false
    | {
        targetName: string;
        configName: string;
      };
  build:
    | false
    | {
        targetName: string;
        configName: string;
        buildDepsName?: string;
        watchDepsName?: string;
        skipBuildCheck?: boolean;
      };
  verboseOutput: boolean;
}

type TscProjectResult = Pick<ProjectConfiguration, 'targets'> & {
  /** Named inputs the targets read from other projects, by project root. */
  referencedNamedInputs?: Record<string, ProjectConfiguration['namedInputs']>;
};

type TsconfigCacheData = {
  data: ParsedTsconfigData;
  hash: string;
  extendedFilesHash: string;
};
type TsconfigCache = {
  version: number;
  data: Record<string, TsconfigCacheData>;
};

interface ProjectContext {
  root: string;
  normalized: string;
  absolute: string;
}

interface ConfigContext {
  originalPath: string;
  absolutePath: string;
  relativePath: string;
  basename: string;
  basenameNoExt: string;
  dirname: string;
  project: ProjectContext;
}

let ts: typeof import('typescript');
const resolvedTypescriptPaths: Record<string, string> = {};

function resolveTypescriptPath(
  projectRoot: string,
  workspaceRoot: string
): string {
  // Resolve from projectRoot first, then workspace paths, with __dirname as a
  // last resort. Required so the lookup works under layouts where @nx/js's real
  // path is outside the workspace tree (e.g. pnpm's enableGlobalVirtualStore),
  // since typescript is not a declared dep.
  resolvedTypescriptPaths[projectRoot] ??= require.resolve('typescript', {
    paths: [projectRoot, ...getNxRequirePaths(workspaceRoot), __dirname],
  });
  return resolvedTypescriptPaths[projectRoot];
}

const TSCONFIG_CACHE_VERSION = 4;
const TS_CONFIG_CACHE_PATH = join(
  workspaceDataDirectory,
  'tsconfig-files.hash'
);
type ReferenceExpansionEntry = {
  configPath: string;
  ownerProject: ProjectContext;
};

type ExtendedConfigExpansionEntry = ReferenceExpansionEntry & {
  pattern: string;
};

type ProjectReferenceExpansionEntry = ReferenceExpansionEntry & {
  pattern: string | undefined;
};

type ReferenceExpansion = {
  extendedConfigs: ExtendedConfigExpansionEntry[];
  projectReferences: ProjectReferenceExpansionEntry[];
};

type ReferenceExpansionCache = Map<string, Map<string, ReferenceExpansion>>;

type ReferenceEdge = ReferenceExpansionEntry & { isReference: boolean };

type InvocationCache = {
  fileHashes: Record<string, string>;
  rawFiles: Record<string, string | undefined>;
  picomatchMatchers: Record<string, (input: string) => boolean>;
  extendedFilesHashes: Map<string, string>;
  configOwners: Map<string, string>;
  projectContexts: Map<string, ProjectContext>;
  configContexts: Map<string, ConfigContext>;
  referenceExpansionCache: ReferenceExpansionCache;
  siblingFiles: Map<string, string[]>;
  /** Project root -> whether this invocation infers a build target for it. */
  inferredBuildTargets: Map<string, boolean>;
  configFileSet?: Set<string>;
  /** Every config file this plugin entry matched, hash-checked on load. */
  entryConfigFiles: Set<string>;
  /** Roots of the projects this entry creates. */
  entryProjectRoots?: Set<string>;
  /** Config path -> the configs it extends or references. */
  referenceEdges: Map<string, ReferenceEdge[]>;
  /** Configs outside this entry, hash-checked this run -> whether they exist. */
  checkedConfigs: Map<string, boolean>;
  /** Config path -> it and the configs it extends, with their file hashes. */
  configChains: Map<string, Map<string, string>>;
};

// Module-level cache store — each invocation gets a unique Symbol key
const cacheStore = new Map<symbol, InvocationCache>();

// Shared tsconfig cache — initialized once per batch, persisted to disk
let tsConfigCacheData: Record<string, TsconfigCacheData> = {};
let tsConfigCacheInitialized = false;

function readFromCache<T extends object>(cachePath: string): T {
  try {
    return process.env.NX_CACHE_PROJECT_GRAPH !== 'false'
      ? readJsonFile<T>(cachePath)
      : ({} as T);
  } catch {
    return {} as T;
  }
}
function readTsConfigCacheData(): Record<string, TsconfigCacheData> {
  const cache = readFromCache<TsconfigCache>(TS_CONFIG_CACHE_PATH);

  if (cache.version !== TSCONFIG_CACHE_VERSION) {
    return {};
  }

  return cache.data;
}

function writeToCache<T extends object>(cachePath: string, data: T) {
  const maxAttempts = 5;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const unique = (Math.random().toString(16) + '00000000').slice(2, 10);
    const tempPath = `${cachePath}.${process.pid}.${unique}.tmp`;
    try {
      writeJsonFile(tempPath, data, { spaces: 0 });
      renameSync(tempPath, cachePath);
      return;
    } catch {
      try {
        unlinkSync(tempPath);
      } catch {}
    }
  }
}
function writeTsConfigCache(data: Record<string, TsconfigCacheData>) {
  writeToCache(TS_CONFIG_CACHE_PATH, {
    version: TSCONFIG_CACHE_VERSION,
    data,
  });
}

function createConfigContext(
  configFilePath: string,
  workspaceRoot: string,
  projectContext: ProjectContext
): ConfigContext {
  const absolutePath = join(workspaceRoot, configFilePath);

  return {
    originalPath: configFilePath,
    absolutePath,
    relativePath: posixRelative(workspaceRoot, absolutePath),
    basename: basename(configFilePath),
    basenameNoExt: basename(configFilePath, '.json'),
    dirname: dirname(absolutePath),
    project: projectContext,
  };
}

function getConfigContext(
  configPath: string,
  workspaceRoot: string,
  cache: InvocationCache
): ConfigContext {
  const absolutePath = isAbsolute(configPath)
    ? normalize(configPath)
    : join(workspaceRoot, configPath);

  let context = cache.configContexts.get(absolutePath);
  if (context) {
    return context;
  }

  const relativePath = relative(workspaceRoot, absolutePath);
  const projectRoot = dirname(relativePath);

  if (!cache.projectContexts.has(projectRoot)) {
    cache.projectContexts.set(projectRoot, {
      root: projectRoot,
      normalized: normalizePath(projectRoot),
      absolute: join(workspaceRoot, projectRoot),
    });
  }

  const newContext = createConfigContext(
    relativePath,
    workspaceRoot,
    cache.projectContexts.get(projectRoot)!
  );

  cache.configContexts.set(absolutePath, newContext);
  return newContext;
}

export const PLUGIN_NAME = '@nx/js/typescript';

const tsConfigGlob = '**/tsconfig*.json';

export const createNodesV2: CreateNodes<TscPluginOptions> = [
  tsConfigGlob,
  async (configFilePaths, options, context) => {
    const normalizedOptions = normalizePluginOptions(options);
    const optionsHash = hashObject(options);
    const targetsCachePath = join(
      workspaceDataDirectory,
      `tsc-${optionsHash}.hash`
    );
    const targetsCache =
      readFromCache<Record<string, TscProjectResult>>(targetsCachePath);

    // Each invocation gets a unique Symbol key — guaranteed no collisions
    const cacheKey = Symbol('tsc-invocation');
    cacheStore.set(cacheKey, {
      fileHashes: {},
      rawFiles: {},
      picomatchMatchers: {},
      extendedFilesHashes: new Map(),
      configOwners: new Map(),
      projectContexts: new Map(),
      configContexts: new Map(),
      referenceExpansionCache: new Map(),
      inferredBuildTargets: new Map(),
      entryConfigFiles: new Set(configFilePaths),
      referenceEdges: new Map(),
      checkedConfigs: new Map(),
      configChains: new Map(),
      siblingFiles: new Map(),
    });
    const cache = cacheStore.get(cacheKey)!;

    initializeTsConfigCache(configFilePaths, context.workspaceRoot, cache);

    const isUsingTsSolutionSetup = _isUsingTsSolutionSetup(
      new FsTree(context.workspaceRoot, false)
    );
    const packageManager = detectPackageManager(context.workspaceRoot);
    const pmc = getPackageManagerCommand(packageManager);
    const lockFileName = getLockFileName(packageManager);
    // Only the noEmit typecheck target lists its compiler packages as inputs
    const typescriptAliasCandidates =
      !isUsingTsSolutionSetup && normalizedOptions.typecheck
        ? readRootTypeScriptAliases(context.workspaceRoot)
        : [];
    const lockFile = typescriptAliasCandidates.length
      ? readLockFileSnapshot(context)
      : undefined;

    const {
      configFilePaths: validConfigFilePaths,
      hashes,
      projectRoots,
    } = await resolveValidConfigFilesAndHashes(
      configFilePaths,
      normalizedOptions,
      hashObject({
        options,
        isUsingTsSolutionSetup,
        typescriptAliasCandidates,
        // Missing when lockfile analysis is off. The per-file hashes read the
        // lockfile separately, so they can't stand in for this read.
        lockFileHash: lockFile?.lockFileHash,
      }),
      context,
      cache,
      lockFileName,
      isUsingTsSolutionSetup
    );

    try {
      const targetsCacheKeys = validConfigFilePaths.map(
        (configFilePath, idx) => `${hashes[idx]}_${configFilePath}`
      );
      // An input naming a package with no graph node fails the task, and a
      // package manager can leave a declared alias uninstalled. Only targets
      // missing from the cache need the lockfile's nodes.
      const typescriptAliases =
        lockFile && targetsCacheKeys.some((key) => !targetsCache[key])
          ? typescriptAliasCandidates.filter((name) =>
              lockFile.hasExternalDependency(name)
            )
          : [];

      return await createNodesFromFiles(
        (configFilePath, options, context, idx) => {
          const projectRoot = projectRoots[idx];
          const targetsCacheKey = targetsCacheKeys[idx];

          const absolutePath = join(context.workspaceRoot, configFilePath);
          const configContext = getConfigContext(
            absolutePath,
            context.workspaceRoot,
            cache
          );

          targetsCache[targetsCacheKey] ??= buildTscTargets(
            configContext,
            options,
            context,
            validConfigFilePaths,
            cache,
            pmc,
            isUsingTsSolutionSetup,
            typescriptAliases
          );

          const { targets, referencedNamedInputs } =
            targetsCache[targetsCacheKey];

          return {
            projects: {
              ...Object.fromEntries(
                Object.entries(referencedNamedInputs ?? {}).map(
                  ([root, namedInputs]) => [root, { namedInputs }]
                )
              ),
              [projectRoot]: {
                targets,
              },
            },
          };
        },
        validConfigFilePaths,
        normalizedOptions,
        context
      );
    } finally {
      writeToCache(targetsCachePath, targetsCache);
      writeTsConfigCache(
        toRelativePaths(tsConfigCacheData, context.workspaceRoot)
      );
      // Delete this invocation's cache — unique Symbol means no cross-invocation impact
      cacheStore.delete(cacheKey);
      // Reset shared tsconfig cache when all invocations are done
      if (cacheStore.size === 0) {
        tsConfigCacheData = {};
        tsConfigCacheInitialized = false;
      }
    }
  },
];

export const createNodes = createNodesV2;

async function resolveValidConfigFilesAndHashes(
  configFilePaths: readonly string[],
  options: NormalizedPluginOptions,
  optionsHash: string,
  context: CreateNodesContext,
  cache: InvocationCache,
  lockFileName: string,
  isUsingTsSolutionSetup: boolean
): Promise<{
  configFilePaths: string[];
  hashes: string[];
  projectRoots: string[];
}> {
  const lockFileHash =
    hashFile(join(context.workspaceRoot, lockFileName)) ?? '';

  const validConfigFilePaths: string[] = [];
  const hashes: string[] = [];
  const projectRoots: string[] = [];

  for await (const configFilePath of configFilePaths) {
    const projectRoot = dirname(configFilePath);
    const absolutePath = join(context.workspaceRoot, configFilePath);
    const configContext = getConfigContext(
      absolutePath,
      context.workspaceRoot,
      cache
    );

    // Skip configs that can't produce any targets based on plugin options
    const isTypecheckConfig =
      configContext.basename ===
      (options.typecheck ? options.typecheck.configName : 'tsconfig.json');
    const isBuildConfig =
      options.build && configContext.basename === options.build.configName;
    if (!isTypecheckConfig && !isBuildConfig) {
      continue;
    }

    if (!checkIfConfigFileShouldBeProject(configContext, cache)) {
      continue;
    }

    projectRoots.push(projectRoot);
    validConfigFilePaths.push(configFilePath);
    const configFileHash = await getConfigFileHash(
      configFilePath,
      context.workspaceRoot,
      configContext.project,
      optionsHash,
      lockFileHash,
      cache
    );
    hashes.push(
      isUsingTsSolutionSetup
        ? configFileHash
        : hashArray([
            configFileHash,
            ...getNoEmitTypecheckHashInputs(
              configContext.project,
              context.workspaceRoot,
              cache
            ),
          ])
    );
  }

  cache.entryProjectRoots = new Set(projectRoots);

  // Inputs follow the whole reference chain: each config in it, and for a
  // build target whether the project owning it gets a build target of its
  // own, known only once every config file is validated.
  const buildConfigName = options.build ? options.build.configName : undefined;
  validConfigFilePaths.forEach((configFilePath, idx) => {
    const config = getConfigContext(
      join(context.workspaceRoot, configFilePath),
      context.workspaceRoot,
      cache
    );
    const tsConfig = retrieveTsConfigFromCache(
      config.absolutePath,
      context.workspaceRoot,
      cache
    );
    const references = getCheckedReferences(
      getDirectExternalReferences(
        tsConfig,
        resolveInternalProjectReferences(
          tsConfig,
          context.workspaceRoot,
          config.project,
          cache
        ),
        context.workspaceRoot,
        config.project,
        cache
      ),
      context.workspaceRoot,
      cache
    );
    if (!references.size) {
      return;
    }
    const referencedProjectRoots = new Set(
      Array.from(references.values(), (ownerProject) => ownerProject.root)
    );
    const chainHashes = new Map<string, string>();
    for (const configPath of references.keys()) {
      getConfigChain(configPath, context.workspaceRoot, cache).forEach(
        (hash, file) => chainHashes.set(file, hash)
      );
    }
    hashes[idx] = hashArray([
      hashes[idx],
      ...Array.from(chainHashes.keys())
        .sort()
        .map((file) => chainHashes.get(file)),
      ...(config.basename === buildConfigName
        ? Array.from(referencedProjectRoots)
            .sort()
            .map(
              (root) =>
                `${root}:${willInferBuildTarget(
                  root,
                  options,
                  validConfigFilePaths,
                  context.workspaceRoot,
                  cache
                )}:${cache.entryProjectRoots.has(normalizePath(root))}`
            )
        : []),
    ]);
  });

  return { configFilePaths: validConfigFilePaths, hashes, projectRoots };
}

/**
 * The cache key is composed by:
 * - hashes of the content of the relevant files that can affect what's inferred by the plugin:
 *   - current config file
 *   - config files extended by the current config file or its internal references (recursively up to the root config file)
 *   - referenced config files that are internal to the owning Nx project of the current config file,
 *     or is a shallow external reference of the owning Nx project
 *   - every referenced config file in the external reference chain and the config files
 *     each extends (added by `resolveValidConfigFilesAndHashes`)
 *   - lock file
 *   - project's package.json
 * - for a build config, whether each project in that chain gets a build target,
 *   and whether this plugin entry creates it (added by
 *   `resolveValidConfigFilesAndHashes`)
 * - hash of the plugin options
 * - current config file path
 */
async function getConfigFileHash(
  configFilePath: string,
  workspaceRoot: string,
  project: ProjectContext,
  optionsHash: string,
  lockFileHash: string,
  cache: InvocationCache
): Promise<string> {
  const fullConfigPath = join(workspaceRoot, configFilePath);

  const tsConfig = retrieveTsConfigFromCache(
    fullConfigPath,
    workspaceRoot,
    cache
  );
  const internalReferencedFiles = resolveInternalProjectReferences(
    tsConfig,
    workspaceRoot,
    project,
    cache
  );
  const extendedConfigFiles = getProjectExtendedConfigFiles(
    tsConfig,
    internalReferencedFiles,
    workspaceRoot,
    cache
  );
  const externalProjectReferences = resolveShallowExternalProjectReferences(
    tsConfig,
    workspaceRoot,
    project,
    cache
  );

  let packageJson = null;
  try {
    packageJson = readJsonFile(
      join(workspaceRoot, project.root, 'package.json')
    );
  } catch {}

  return hashArray([
    ...[
      fullConfigPath,
      ...extendedConfigFiles.files.sort(),
      ...Object.keys(internalReferencedFiles).sort(),
      ...Object.keys(externalProjectReferences).sort(),
    ].map((file) => getFileHash(file, workspaceRoot, cache)),
    ...extendedConfigFiles.packages.sort(),
    lockFileHash,
    optionsHash,
    ...(packageJson ? [hashObject(packageJson)] : []),
  ]);
}

function checkIfConfigFileShouldBeProject(
  config: ConfigContext,
  cache: InvocationCache
): boolean {
  // Do not create a project for the workspace root tsconfig files.
  if (config.project.root === '.') {
    return false;
  }

  // Do not create a project if package.json and project.json isn't there.
  const siblingFiles = readSiblingFiles(config.project, cache);
  if (
    !siblingFiles.includes('package.json') &&
    !siblingFiles.includes('project.json')
  ) {
    return false;
  }

  cache.configOwners.set(config.relativePath, config.project.normalized);

  // Do not create a project if it's not a tsconfig.json and there is no tsconfig.json in the same directory
  if (
    config.basename !== 'tsconfig.json' &&
    !siblingFiles.includes('tsconfig.json')
  ) {
    return false;
  }

  // Do not create project for Next.js projects since they are not compatible with
  // project references and typecheck will fail.
  if (
    siblingFiles.includes('next.config.js') ||
    siblingFiles.includes('next.config.cjs') ||
    siblingFiles.includes('next.config.mjs') ||
    siblingFiles.includes('next.config.ts')
  ) {
    return false;
  }

  return true;
}

function buildTscTargets(
  config: ConfigContext,
  options: NormalizedPluginOptions,
  context: CreateNodesContext,
  configFiles: readonly string[],
  cache: InvocationCache,
  pmc: ReturnType<typeof getPackageManagerCommand>,
  isUsingTsSolutionSetup: boolean,
  typescriptAliases: string[]
): TscProjectResult {
  const targets: Record<string, TargetConfiguration> = {};
  const referencedNamedInputs: TscProjectResult['referencedNamedInputs'] = {};
  const namedInputs = getNamedInputs(config.project.root, context);
  const tsConfig = retrieveTsConfigFromCache(
    config.absolutePath,
    context.workspaceRoot,
    cache
  );

  let internalProjectReferences: Record<string, ParsedTsconfigData>;
  if (
    options.typecheck &&
    config.basename === options.typecheck.configName &&
    tsConfig.raw?.['nx']?.addTypecheckTarget !== false
  ) {
    internalProjectReferences = resolveInternalProjectReferences(
      tsConfig,
      context.workspaceRoot,
      config.project,
      cache
    );
    const externalProjectReferences = resolveShallowExternalProjectReferences(
      tsConfig,
      context.workspaceRoot,
      config.project,
      cache
    );
    const targetName = options.typecheck.targetName;
    const compiler = options.compiler;
    // `tsc --build` needs composite projects, so other setups check without
    // emitting, and skip projects whose build already type-checks.
    if (!isUsingTsSolutionSetup) {
      const siblingFiles = readSiblingFiles(config.project, cache);
      if (
        !buildTypechecksProject(
          siblingFiles,
          readProjectTargets(config.project.absolute, siblingFiles)
        )
      ) {
        targets[targetName] = createTypecheckTarget({
          mode: 'noEmit',
          projectRoot: config.project.normalized,
          pmc,
          tsConfig: selectTypecheckTsConfig(
            siblingFiles.filter((file) => /^tsconfig.*\.json$/.test(file))
          ),
          compiler,
          typescriptAliases,
          // Like the framework targets it replaces: `{workspaceRoot}` inputs
          // would mark the project affected by any root tsconfig change.
          namedInputs,
        });
      }
    } else if (!targets[targetName]) {
      let buildTargetName: string | undefined;
      if (options.build && targets[options.build.targetName]) {
        // we already processed and have a build target
        buildTargetName = options.build.targetName;
      } else if (
        options.build &&
        willInferBuildTarget(
          config.project.root,
          options,
          configFiles,
          context.workspaceRoot,
          cache
        )
      ) {
        buildTargetName = options.build.targetName;
      }

      const target = createTypecheckTarget({
        mode: 'build',
        projectRoot: config.project.normalized,
        pmc,
        tsConfig: options.typecheck.configName,
        compiler,
        targetName,
        buildTargetName,
        verboseOutput: options.verboseOutput,
        inputs: getInputs(
          namedInputs,
          config,
          tsConfig,
          internalProjectReferences,
          context.workspaceRoot,
          cache
        ),
        outputs: getOutputs(
          config,
          tsConfig,
          internalProjectReferences,
          context.workspaceRoot,
          /* emitDeclarationOnly */ true
        ),
      });
      if (
        tsConfig.options.noEmit ||
        Object.values(internalProjectReferences).some(
          (ref) => ref.options.noEmit
        ) ||
        Object.values(externalProjectReferences).some(
          (ref) => ref.options.noEmit
        )
      ) {
        // `tsc --build` does not work with `noEmit: true`
        target.command = `echo "The 'typecheck' target is disabled because one or more project references set 'noEmit: true' in their tsconfig. Remove this property to resolve this issue."`;
      }

      targets[targetName] = target;
    }
  }

  // Build target
  if (
    options.build &&
    config.basename === options.build.configName &&
    (options.build.skipBuildCheck ||
      isValidPackageJsonBuildConfig(
        tsConfig,
        context.workspaceRoot,
        config.project.root
      ))
  ) {
    internalProjectReferences ??= resolveInternalProjectReferences(
      tsConfig,
      context.workspaceRoot,
      config.project,
      cache
    );
    const targetName = options.build.targetName;
    const compiler = options.compiler;

    targets[targetName] = {
      dependsOn: [`^${targetName}`],
      command: `${compiler} --build${getTsConfigArg(options.build.configName)}${
        options.verboseOutput ? ' --verbose' : ''
      }`,
      options: { cwd: config.project.normalized },
      cache: true,
      inputs: getInputs(
        namedInputs,
        config,
        tsConfig,
        internalProjectReferences,
        context.workspaceRoot,
        cache,
        (projectRoot) =>
          willInferBuildTarget(
            projectRoot,
            options,
            configFiles,
            context.workspaceRoot,
            cache
          ),
        referencedNamedInputs
      ),
      outputs: getOutputs(
        config,
        tsConfig,
        internalProjectReferences,
        context.workspaceRoot,
        // should be false for build target, but providing it just in case is set to true
        tsConfig.options.emitDeclarationOnly
      ),
      syncGenerators: ['@nx/js:typescript-sync'],
      metadata: {
        technologies: ['typescript'],
        description: 'Builds the project with `tsc`.',
        help: {
          command: `${pmc.exec} ${compiler} --build --help`,
          example: {
            args: ['--force'],
          },
        },
      },
    };

    addBuildAndWatchDepsTargets(
      context.workspaceRoot,
      config.project.root,
      targets,
      {
        buildDepsTargetName: options.build.buildDepsName,
        watchDepsTargetName: options.build.watchDepsName,
      },
      pmc
    );
  }

  return Object.keys(referencedNamedInputs).length
    ? { targets, referencedNamedInputs }
    : { targets };
}

/**
 * Files that decide the `noEmit` typecheck target: the sibling tsconfigs and
 * bundler configs by name, and `project.json` by content.
 */
function getNoEmitTypecheckHashInputs(
  project: ProjectContext,
  workspaceRoot: string,
  cache: InvocationCache
): string[] {
  const siblingFiles = readSiblingFiles(project, cache);
  return [
    ...siblingFiles
      .filter((file) =>
        /^(tsconfig.*\.json|(webpack|rspack|rollup)\.config\..+)$/.test(file)
      )
      .sort(),
    ...(siblingFiles.includes('project.json')
      ? [
          getFileHash(
            join(project.absolute, 'project.json'),
            workspaceRoot,
            cache
          ),
        ]
      : []),
  ];
}

function readSiblingFiles(
  project: ProjectContext,
  cache: InvocationCache
): string[] {
  let files = cache.siblingFiles.get(project.absolute);
  if (!files) {
    files = readdirSync(project.absolute);
    cache.siblingFiles.set(project.absolute, files);
  }
  return files;
}

function readProjectTargets(
  projectRoot: string,
  siblingFiles: string[]
): ProjectConfiguration['targets'] {
  return {
    ...readTargets(
      projectRoot,
      siblingFiles,
      'package.json',
      (json) => json.nx?.targets
    ),
    ...readTargets(
      projectRoot,
      siblingFiles,
      'project.json',
      (json) => json.targets
    ),
  };
}

function readTargets(
  projectRoot: string,
  siblingFiles: string[],
  file: string,
  getTargets: (json: any) => ProjectConfiguration['targets']
): ProjectConfiguration['targets'] {
  if (!siblingFiles.includes(file)) {
    return undefined;
  }
  try {
    return getTargets(readJsonFile(join(projectRoot, file)));
  } catch {
    return undefined;
  }
}

const PACKAGE_JSON_RESOLUTION_FIELDS = [
  'name',
  'type',
  'exports',
  'imports',
  'main',
  'module',
  'types',
  'typings',
  'typesVersions',
];

/**
 * Whether this plugin invocation infers a build target for the project.
 * Another plugin, or another entry of this one, may still give it one.
 */
function willInferBuildTarget(
  projectRoot: string,
  options: NormalizedPluginOptions,
  configFiles: readonly string[],
  workspaceRoot: string,
  cache: InvocationCache
): boolean {
  if (!options.build) {
    return false;
  }
  const known = cache.inferredBuildTargets.get(projectRoot);
  if (known !== undefined) {
    return known;
  }
  // Asked once per referenced project of every config, so not a scan each time.
  cache.configFileSet ??= new Set(configFiles);
  const buildConfigPath = joinPathFragments(
    projectRoot,
    options.build.configName
  );
  const inferred =
    cache.configFileSet.has(buildConfigPath) &&
    (options.build.skipBuildCheck ||
      isValidPackageJsonBuildConfig(
        retrieveTsConfigFromCache(buildConfigPath, workspaceRoot, cache),
        workspaceRoot,
        projectRoot
      ));
  cache.inferredBuildTargets.set(projectRoot, inferred);
  return inferred;
}

function getInputs(
  namedInputs: NxJsonConfiguration['namedInputs'],
  config: ConfigContext,
  tsConfig: ParsedTsconfigData,
  internalProjectReferences: Record<string, ParsedTsconfigData>,
  workspaceRoot: string,
  cache: InvocationCache,
  // Set for a build target: says whether a referenced project is built by a
  // task of its own. `tsc --build` compiles the others from their sources.
  isBuiltProject?: (projectRoot: string) => boolean,
  // Receives the named inputs the returned inputs read from other projects.
  referencedNamedInputs?: TscProjectResult['referencedNamedInputs']
): TargetConfiguration['inputs'] {
  const configFiles = new Set<string>();
  // TODO(leo): temporary disable external dependencies until we support hashing
  // glob patterns from external dependencies
  // const externalDependencies = ['typescript'];

  const extendedConfigFiles = getProjectExtendedConfigFiles(
    tsConfig,
    internalProjectReferences,
    workspaceRoot,
    cache
  );
  extendedConfigFiles.files.forEach((configPath) => {
    configFiles.add(configPath);
  });
  // externalDependencies.push(...extendedConfigFiles.packages);

  const includePaths = new Set<string>();
  const excludePaths = new Set<string>();
  const projectTsConfigFiles: [string, ParsedTsconfigData][] = [
    [config.originalPath, tsConfig],
    ...Object.entries(internalProjectReferences),
  ];
  const absoluteProjectRoot = config.project.absolute;

  if (!ts) {
    ts = require(resolveTypescriptPath(absoluteProjectRoot, workspaceRoot));
  }
  // https://github.com/microsoft/TypeScript/blob/19b777260b26aac5707b1efd34202054164d4a9d/src/compiler/utilities.ts#L9869
  const supportedTSExtensions: readonly Extension[] = [
    ts.Extension.Ts,
    ts.Extension.Tsx,
    ts.Extension.Dts,
    ts.Extension.Cts,
    ts.Extension.Dcts,
    ts.Extension.Mts,
    ts.Extension.Dmts,
  ];
  // https://github.com/microsoft/TypeScript/blob/19b777260b26aac5707b1efd34202054164d4a9d/src/compiler/utilities.ts#L9878
  const allSupportedExtensions: readonly Extension[] = [
    ts.Extension.Ts,
    ts.Extension.Tsx,
    ts.Extension.Dts,
    ts.Extension.Js,
    ts.Extension.Jsx,
    ts.Extension.Cts,
    ts.Extension.Dcts,
    ts.Extension.Cjs,
    ts.Extension.Mts,
    ts.Extension.Dmts,
    ts.Extension.Mjs,
  ];

  // A spec is an implicit glob over a directory if its last component has no
  // extension and no glob characters. TypeScript normalizes the path before
  // checking its last component, so specs like "." and ".." resolve to a
  // directory name first.
  // https://github.com/microsoft/TypeScript/blob/19b777260b26aac5707b1efd34202054164d4a9d/src/compiler/utilities.ts#L9577-L9585
  const isImplicitGlobSpec = (
    spec: string,
    baseDir = absoluteProjectRoot
  ): boolean => !/[.*?]/.test(basename(resolve(baseDir, spec)));

  const getExtensions = (config: ParsedTsconfigData): Extension[] => {
    const extensions = config.options.allowJs
      ? [...allSupportedExtensions]
      : [...supportedTSExtensions];
    if (config.options.resolveJsonModule) {
      extensions.push(ts.Extension.Json);
    }
    return extensions;
  };

  const normalizeInput = (
    input: string,
    config: ParsedTsconfigData
  ): string[] => {
    // An "includes" path "foo" is implicitly a glob "foo/**/*"
    if (isImplicitGlobSpec(input)) {
      return getExtensions(config).map((ext) => `${input}/**/*${ext}`);
    }

    return [input];
  };

  const configDirTemplate = '${configDir}';
  const substituteConfigDir = (p: string) =>
    p.startsWith(configDirTemplate) ? p.replace(configDirTemplate, './') : p;

  // Helper function to get or create cached picomatch matchers
  const getOrCreateMatcher = (pattern: string) => {
    if (!cache.picomatchMatchers[pattern]) {
      cache.picomatchMatchers[pattern] = picomatch(pattern);
    }
    return cache.picomatchMatchers[pattern];
  };

  projectTsConfigFiles.forEach(([configPath, tsconfig]) => {
    configFiles.add(configPath);
    const offset = relative(absoluteProjectRoot, dirname(configPath));
    (tsconfig.raw?.include ?? []).forEach((p: string) => {
      const normalized = normalizeInput(
        join(offset, substituteConfigDir(p)),
        tsconfig
      );
      normalized.forEach((input) => includePaths.add(input));
    });

    if (tsconfig.raw?.exclude) {
      /**
       * We need to filter out the exclude paths that are already included in
       * other tsconfig files. If they are not included in other tsconfig files,
       * they still correctly apply to the current file and we should keep them.
       */
      const otherFilesInclude: string[] = [];
      projectTsConfigFiles.forEach(([path, c]) => {
        if (path !== configPath) {
          otherFilesInclude.push(
            ...(c.raw?.include ?? []).map(substituteConfigDir)
          );
        }
      });
      tsconfig.raw.exclude.forEach((e: string) => {
        const excludePath = substituteConfigDir(e);
        if (
          !otherFilesInclude.some((includePath) =>
            excludeOverlapsInclude(includePath, excludePath, getOrCreateMatcher)
          )
        ) {
          // TS treats an implicit-glob exclude like "dist" as excluding the
          // whole subtree, so emit it as "dist/**/*".
          excludePaths.add(
            isImplicitGlobSpec(excludePath)
              ? `${excludePath}/**/*`
              : excludePath
          );
        }
      });
    }
  });

  const inputs: TargetConfiguration['inputs'] = [];
  if (includePaths.size) {
    if (existsSync(join(workspaceRoot, config.project.root, 'package.json'))) {
      inputs.push('{projectRoot}/package.json');
    }
    inputs.push(
      ...new Set(
        Array.from(configFiles).map((p: string) =>
          filePathToInput(p, workspaceRoot, config.project)
        )
      ),
      ...Array.from(includePaths).map((p: string) =>
        tsSpecToInput(
          joinPathFragments(config.project.root, p),
          workspaceRoot,
          config.project
        )
      )
    );
  } else {
    // If we couldn't identify any include paths, we default to the default
    // named inputs.
    inputs.push('production' in namedInputs ? 'production' : 'default');
  }

  if (excludePaths.size) {
    inputs.push(
      ...Array.from(excludePaths).map(
        (p: string) =>
          `!${tsSpecToInput(
            joinPathFragments(config.project.root, p),
            workspaceRoot,
            config.project
          )}`
      )
    );
  }

  // tsc --build reads .d.ts/.d.cts/.d.mts and .tsbuildinfo files from dependent
  // tasks, not the source files of dependencies. This correctly tracks build
  // outputs from both external project references and same-project task
  // dependencies (e.g. build-native producing .d.ts files that may be excluded
  // from file watching via .nxignore). Declaration files are also read from
  // the deps projects sources.

  inputs.push({
    dependentTasksOutputFiles: '**/*.{d.ts,d.cts,d.mts,tsbuildinfo}',
    transitive: true,
  });
  inputs.push({
    fileset: '{projectRoot}/**/*.{d.ts,d.cts,d.mts}',
    dependencies: true,
  });

  const externalRefs = getExternalProjectReferences(
    tsConfig,
    internalProjectReferences,
    workspaceRoot,
    config.project,
    cache
  );
  inputs.push(...externalRefs.tsconfigPatterns);

  // TS resolves an import of a referenced project through these fields of its
  // package.json. The rest of the file, such as its version, changes nothing.
  const referencedProjects = new Set<string>();
  for (const { ownerProject } of externalRefs.references) {
    if (
      ownerProject.normalized === config.project.normalized ||
      referencedProjects.has(ownerProject.root)
    ) {
      continue;
    }
    referencedProjects.add(ownerProject.root);
    // Not conditional on the file existing: one added later must count.
    inputs.push({
      json: `{workspaceRoot}/${escapeGlob(
        joinPathFragments(ownerProject.root, 'package.json')
      )}`,
      fields: [...PACKAGE_JSON_RESOLUTION_FIELDS],
      always: true,
    });
  }

  if (isBuiltProject) {
    // No task emits the declarations of a referenced project that is not
    // built, so the `dependentTasksOutputFiles` input above never sees them.
    // `tsc --build` compiles that project itself, so its sources are inputs.
    // `always` keeps them in the hash when an Ultracache recording, made
    // while the declarations happened to exist, read none of these sources.
    const sourceInputs = new Map<
      string,
      NonNullable<TargetConfiguration['inputs']>[number]
    >();
    const addSourceInput = (
      input: NonNullable<TargetConfiguration['inputs']>[number]
    ) => sourceInputs.set(JSON.stringify(input), input);
    for (const ref of externalRefs.references) {
      if (
        ref.ownerProject.normalized === config.project.normalized ||
        isBuiltProject(ref.ownerProject.root)
      ) {
        continue;
      }
      const refTsConfig = retrieveTsConfigFromCache(
        ref.configPath,
        workspaceRoot,
        cache
      );
      const refDir = dirname(ref.configPath);
      const refRoot = ref.ownerProject.normalized;
      const toRelativePath = (spec: string) =>
        joinPathFragments(substituteConfigDir(spec));
      // `*.ts` already matches `*.d.ts`, and the same for `.cts` and `.mts`.
      const sourceExtensions = `.{${getExtensions(refTsConfig)
        .map((ext) => ext.slice(1))
        .filter((ext) => !ext.startsWith('d.'))
        .join(',')}}`;
      const sourceGlob = (dir: string) =>
        `${widenTsSpec(joinPathFragments(dir, '**/*'))}${sourceExtensions}`;
      type Spec = [path: string, toGlob: (path: string) => string];
      const positives: Spec[] = [
        // TS includes everything under the config's directory by default.
        ...(refTsConfig.raw?.include || refTsConfig.raw?.files
          ? []
          : [['.', sourceGlob] as Spec]),
        ...(refTsConfig.raw?.include ?? []).map((spec: string): Spec => [
          toRelativePath(spec),
          isImplicitGlobSpec(spec, refDir) ? sourceGlob : widenTsSpec,
        ]),
      ];
      const negatives: Spec[] = refTsConfig.raw?.exclude
        ? refTsConfig.raw.exclude
            // A `?` exclude can remove a non-ASCII name TS compiles, see
            // `widenTsSpec`.
            .filter((spec: string) => !`${refRoot}/${spec}`.includes('?'))
            .map((spec: string): Spec => [
              toRelativePath(
                isImplicitGlobSpec(spec, refDir) ? `${spec}/**/*` : spec
              ),
              escapeTsSpec,
            ])
        : // TS leaves its output directories out unless `exclude` is set.
          [refTsConfig.options.outDir, refTsConfig.options.declarationDir]
            .filter(Boolean)
            .map((dir): Spec => [
              normalizePath(relative(refDir, dir)),
              (path) => `${escapeGlob(path)}/**/*`,
            ]);
      // TS reads `files` entries as literal paths, not specs.
      const files = (refTsConfig.raw?.files ?? []).map((file: string): Spec => [
        toRelativePath(file),
        escapeGlob,
      ]);
      // Workspace filesets also match files owned by projects nested in the
      // reference, which a project's own file set leaves out.
      const toFileset = ([path, toGlob]: Spec) =>
        `{workspaceRoot}/${toGlob(joinPathFragments(refRoot, path))}`;

      // Only a project this entry creates is sure to carry the named input.
      // Without it, the excludes would filter every workspace fileset of the
      // task, so they are left out.
      if (!cache.entryProjectRoots.has(refRoot)) {
        for (const spec of [...positives, ...files]) {
          addSourceInput({ fileset: toFileset(spec), always: true });
        }
        continue;
      }
      // A project-scoped input is hashed as its own group, so its negatives
      // filter only its own files.
      const addScopedInput = (name: string, filesets: string[]) => {
        referencedNamedInputs[refRoot] ??= {};
        referencedNamedInputs[refRoot][name] = filesets;
        addSourceInput({
          input: name,
          projects: `directory:${escapeGlob(refRoot)}`,
          always: true,
        });
      };
      const name = `${PLUGIN_NAME}:${basename(ref.configPath)}`;
      if (positives.length) {
        addScopedInput(name, [
          ...positives.map(toFileset),
          ...negatives.map((spec) => `!${toFileset(spec)}`),
        ]);
      }
      // `exclude` never removes a `files` entry, so they get an input of
      // their own without the negatives.
      if (files.length) {
        addScopedInput(`${name}:files`, files.map(toFileset));
      }
    }
    inputs.push(...sourceInputs.values());
  }

  // inputs.push({ externalDependencies });

  return inputs;
}

function getOutputs(
  config: ConfigContext,
  rootTsConfig: ParsedTsconfigData,
  internalProjectReferences: Record<string, ParsedTsconfigData>,
  workspaceRoot: string,
  emitDeclarationOnly: boolean
): string[] {
  const outputs = new Set<string>();

  // We could have more surgical outputs based on the tsconfig options, but the
  // user could override them through the command line and that wouldn't be
  // reflected in the outputs. So, we just include everything that could be
  // produced by the tsc command.
  [
    { configPath: config.absolutePath, tsConfig: rootTsConfig },
    ...Object.entries(internalProjectReferences).map(
      ([internalConfigPath, internalConfig]) => ({
        configPath: internalConfigPath,
        tsConfig: internalConfig,
      })
    ),
  ].forEach(({ configPath, tsConfig }) => {
    if (tsConfig.options.outFile) {
      const outFileName = basename(tsConfig.options.outFile, '.js');
      const outFileDir = dirname(tsConfig.options.outFile);
      outputs.add(
        pathToInputOrOutput(
          tsConfig.options.outFile,
          workspaceRoot,
          config.project
        )
      );
      // outFile is not be used with .cjs, .mjs, .jsx, so the list is simpler
      const outDir = relative(workspaceRoot, outFileDir);
      outputs.add(
        pathToInputOrOutput(
          joinPathFragments(outDir, `${outFileName}.js.map`),
          workspaceRoot,
          config.project
        )
      );
      outputs.add(
        pathToInputOrOutput(
          joinPathFragments(outDir, `${outFileName}.d.ts`),
          workspaceRoot,
          config.project
        )
      );
      outputs.add(
        pathToInputOrOutput(
          joinPathFragments(outDir, `${outFileName}.d.ts.map`),
          workspaceRoot,
          config.project
        )
      );
    } else if (tsConfig.options.outDir) {
      if (emitDeclarationOnly) {
        outputs.add(
          pathToInputOrOutput(
            joinPathFragments(
              tsConfig.options.outDir,
              '**/*.{d.ts,d.cts,d.mts}'
            ),
            workspaceRoot,
            config.project
          )
        );
        if (tsConfig.options.declarationMap) {
          outputs.add(
            pathToInputOrOutput(
              joinPathFragments(
                tsConfig.options.outDir,
                '**/*.{d.ts,d.cts,d.mts}.map'
              ),
              workspaceRoot,
              config.project
            )
          );
        }
      } else {
        // List specific tsc output extensions instead of claiming the
        // entire outDir, so other tasks that write into the same
        // directory (e.g. copy-assets for .node/.wasm files) don't
        // have their outputs captured by the tsc build cache.
        const jsonExt = tsConfig.options.resolveJsonModule ? ',json' : '';
        outputs.add(
          pathToInputOrOutput(
            joinPathFragments(
              tsConfig.options.outDir,
              `**/*.{js,cjs,mjs,jsx${jsonExt},d.ts,d.cts,d.mts}{,.map}`
            ),
            workspaceRoot,
            config.project
          )
        );
      }
    } else if (
      tsConfig.raw?.include?.length ||
      tsConfig.raw?.files?.length ||
      (!tsConfig.raw?.include && !tsConfig.raw?.files)
    ) {
      // tsc produce files in place when no outDir or outFile is set
      outputs.add(joinPathFragments('{projectRoot}', '**/*.js'));
      outputs.add(joinPathFragments('{projectRoot}', '**/*.cjs'));
      outputs.add(joinPathFragments('{projectRoot}', '**/*.mjs'));
      outputs.add(joinPathFragments('{projectRoot}', '**/*.jsx'));
      outputs.add(joinPathFragments('{projectRoot}', '**/*.js.map')); // should also include .cjs and .mjs data
      outputs.add(joinPathFragments('{projectRoot}', '**/*.jsx.map'));
      outputs.add(joinPathFragments('{projectRoot}', '**/*.d.ts'));
      outputs.add(joinPathFragments('{projectRoot}', '**/*.d.cts'));
      outputs.add(joinPathFragments('{projectRoot}', '**/*.d.mts'));
      outputs.add(joinPathFragments('{projectRoot}', '**/*.d.ts.map'));
      outputs.add(joinPathFragments('{projectRoot}', '**/*.d.cts.map'));
      outputs.add(joinPathFragments('{projectRoot}', '**/*.d.mts.map'));
    }

    // tsc --build always produces a tsbuildinfo file.
    outputs.add(
      getTsBuildInfoOutputPath(
        tsConfig,
        configPath,
        workspaceRoot,
        config.project
      )
    );
  });

  return Array.from(outputs);
}

/**
 * Returns the path to the tsbuildinfo file that tsc --build will produce.
 * tsc always emits this file in build mode (incremental is implicit).
 */
function getTsBuildInfoOutputPath(
  tsConfig: ParsedTsconfigData,
  configPath: string,
  workspaceRoot: string,
  project: ProjectContext
): string {
  if (tsConfig.options.tsBuildInfoFile) {
    return pathToInputOrOutput(
      tsConfig.options.tsBuildInfoFile,
      workspaceRoot,
      project
    );
  }

  if (tsConfig.options.outFile) {
    const outFileName = basename(tsConfig.options.outFile, '.js');
    const outDir = relative(workspaceRoot, dirname(tsConfig.options.outFile));
    return pathToInputOrOutput(
      joinPathFragments(outDir, `${outFileName}.tsbuildinfo`),
      workspaceRoot,
      project
    );
  }

  const configPathNoExt = join(
    dirname(configPath),
    basename(configPath, '.json')
  );

  if (tsConfig.options.outDir) {
    // When rootDir is set, tsc resolves the config path (sans extension)
    // relative to rootDir against outDir, which can place the file outside
    // outDir (e.g. rootDir 'src' with the config one level up emits to the
    // parent of outDir). Without rootDir it just drops the file in outDir.
    // Mirror tsc's getTsBuildInfoEmitOutputFilePath so the declared output
    // matches what's emitted.
    const buildInfoPath = tsConfig.options.rootDir
      ? `${resolve(
          tsConfig.options.outDir,
          relative(tsConfig.options.rootDir, configPathNoExt)
        )}.tsbuildinfo`
      : joinPathFragments(
          tsConfig.options.outDir,
          `${basename(configPathNoExt)}.tsbuildinfo`
        );

    return pathToInputOrOutput(buildInfoPath, workspaceRoot, project);
  }

  return joinPathFragments(
    '{projectRoot}',
    `${basename(configPathNoExt)}.tsbuildinfo`
  );
}

/**
 * Whether excluding `exclude` could remove a file that `include` hashes. Both
 * are paths or globs relative to the same directory.
 */
function excludeOverlapsInclude(
  include: string,
  exclude: string,
  getMatcher: (pattern: string) => (path: string) => boolean
): boolean {
  const normalizedInclude = stripDotSlash(include);
  const normalizedExclude = stripDotSlash(exclude);
  if (
    getMatcher(normalizedExclude)(normalizedInclude) ||
    getMatcher(normalizedInclude)(normalizedExclude)
  ) {
    return true;
  }
  // A non-glob include ("src", ".", a file) covers its whole subtree.
  if (/[*?]/.test(normalizedInclude)) {
    return false;
  }
  const segments = normalizedExclude.split('/');
  const firstGlobSegment = segments.findIndex((s) => /[*?]/.test(s));
  const staticPrefix = (
    firstGlobSegment === -1 ? segments : segments.slice(0, firstGlobSegment)
  ).join('/');
  const rel = relative(resolve(normalizedInclude), resolve(staticPrefix));
  return !rel.startsWith('..') && !isAbsolute(rel);
}

function stripDotSlash(path: string): string {
  return path.startsWith('./') ? path.slice(2) : path;
}

function pathToInputOrOutput(
  path: string,
  workspaceRoot: string,
  project: ProjectContext
): string {
  const [root, relativePath] = rootAndRelativePath(
    path,
    workspaceRoot,
    project
  );
  return joinPathFragments(root, relativePath);
}

/**
 * An input for one real file, escaped so glob characters in its path match
 * literally.
 */
function filePathToInput(
  path: string,
  workspaceRoot: string,
  project: ProjectContext
): string {
  const [root, relativePath] = rootAndRelativePath(
    path,
    workspaceRoot,
    project
  );
  return `${root}/${escapeGlob(relativePath)}`;
}

/**
 * An input for a tsconfig include or exclude spec. TS reads only `*` and `?`
 * as wildcards, so every other glob character is escaped.
 */
function tsSpecToInput(
  spec: string,
  workspaceRoot: string,
  project: ProjectContext
): string {
  const [root, relativePath] = rootAndRelativePath(
    spec,
    workspaceRoot,
    project
  );
  const escaped = escapeTsSpec(relativePath);
  return escaped ? `${root}/${escaped}` : root;
}

/** Escapes every glob character in a tsconfig spec except `*` and `?`. */
function escapeTsSpec(spec: string): string {
  return spec
    .split(/([*?])/)
    .map((part, i) => (i % 2 ? part : escapeGlob(part)))
    .join('');
}

/**
 * Like `escapeTsSpec`, but turns each run of wildcards that holds a `?` into
 * one `*`. Nx matches `?` against one byte and TS against one UTF-16 unit, so
 * a `?` misses names such as `é.ts` that TS matches. One `*` matches them all
 * without growing into a `**` that crosses directories.
 */
function widenTsSpec(spec: string): string {
  return spec
    .split(/([*?]+)/)
    .map((part, i) =>
      i % 2 ? (part.includes('?') ? '*' : part) : escapeGlob(part)
    )
    .join('');
}

function rootAndRelativePath(
  path: string,
  workspaceRoot: string,
  project: ProjectContext
): ['{projectRoot}' | '{workspaceRoot}', string] {
  const fullPath = resolve(workspaceRoot, path);
  const pathRelativeToProjectRoot = normalizePath(
    relative(project.absolute, fullPath)
  );
  if (pathRelativeToProjectRoot.startsWith('..')) {
    return [
      '{workspaceRoot}',
      normalizePath(relative(workspaceRoot, fullPath)),
    ];
  }
  return ['{projectRoot}', pathRelativeToProjectRoot];
}

function getExtendedConfigFiles(
  tsConfig: ParsedTsconfigData,
  workspaceRoot: string,
  cache: InvocationCache,
  extendedConfigFiles = new Set<string>(),
  extendedExternalPackages = new Set<string>()
): {
  files: string[];
  packages: string[];
} {
  for (const extendedConfigFile of tsConfig.extendedConfigFiles) {
    if (extendedConfigFile.externalPackage) {
      extendedExternalPackages.add(extendedConfigFile.externalPackage);
    } else if (extendedConfigFile.filePath) {
      extendedConfigFiles.add(extendedConfigFile.filePath);
      getExtendedConfigFiles(
        retrieveTsConfigFromCache(
          extendedConfigFile.filePath,
          workspaceRoot,
          cache
        ),
        workspaceRoot,
        cache,
        extendedConfigFiles,
        extendedExternalPackages
      );
    }
  }

  return {
    files: Array.from(extendedConfigFiles),
    packages: Array.from(extendedExternalPackages),
  };
}

/**
 * Extended config files of the tsconfig and its internal project references,
 * which `tsc --build` reads along with them.
 */
function getProjectExtendedConfigFiles(
  tsConfig: ParsedTsconfigData,
  internalProjectReferences: Record<string, ParsedTsconfigData>,
  workspaceRoot: string,
  cache: InvocationCache
): {
  files: string[];
  packages: string[];
} {
  const files = new Set<string>();
  const packages = new Set<string>();
  for (const config of [
    tsConfig,
    ...Object.values(internalProjectReferences),
  ]) {
    getExtendedConfigFiles(config, workspaceRoot, cache, files, packages);
  }

  return { files: Array.from(files), packages: Array.from(packages) };
}

function resolveInternalProjectReferences(
  tsConfig: ParsedTsconfigData,
  workspaceRoot: string,
  project: ProjectContext,
  cache: InvocationCache,
  projectReferences: Record<string, ParsedTsconfigData> = {}
): Record<string, ParsedTsconfigData> {
  if (!tsConfig.projectReferences?.length) {
    return {};
  }

  for (const ref of tsConfig.projectReferences) {
    let refConfigPath = ref.path;
    if (projectReferences[refConfigPath]) {
      continue;
    }

    if (!existsSync(refConfigPath)) {
      continue;
    }

    if (!refConfigPath.endsWith('.json')) {
      refConfigPath = join(refConfigPath, 'tsconfig.json');
    }

    const refContext = getConfigContext(refConfigPath, workspaceRoot, cache);

    if (isExternalProjectReference(refContext, project, workspaceRoot, cache)) {
      continue;
    }
    projectReferences[refConfigPath] = retrieveTsConfigFromCache(
      refConfigPath,
      workspaceRoot,
      cache
    );

    resolveInternalProjectReferences(
      projectReferences[refConfigPath],
      workspaceRoot,
      project,
      cache,
      projectReferences
    );
  }

  return projectReferences;
}

function resolveShallowExternalProjectReferences(
  tsConfig: ParsedTsconfigData,
  workspaceRoot: string,
  project: ProjectContext,
  cache: InvocationCache,
  projectReferences: Record<string, ParsedTsconfigData> = {}
): Record<string, ParsedTsconfigData> {
  if (!tsConfig.projectReferences?.length) {
    return projectReferences;
  }

  for (const ref of tsConfig.projectReferences) {
    let refConfigPath = ref.path;
    if (projectReferences[refConfigPath]) {
      continue;
    }

    if (!existsSync(refConfigPath)) {
      continue;
    }

    if (!refConfigPath.endsWith('.json')) {
      refConfigPath = join(refConfigPath, 'tsconfig.json');
    }

    const refContext = getConfigContext(refConfigPath, workspaceRoot, cache);

    if (isExternalProjectReference(refContext, project, workspaceRoot, cache)) {
      projectReferences[refConfigPath] = retrieveTsConfigFromCache(
        refConfigPath,
        workspaceRoot,
        cache
      );
    }
  }

  return projectReferences;
}

/**
 * Walks the project reference chain, including any `extends` chains within
 * those refs. `tsconfigPatterns` are the unique tsconfig paths it reaches,
 * relative to their project root, as `^{projectRoot}/...` input patterns.
 */
function getExternalProjectReferences(
  tsConfig: ParsedTsconfigData,
  internalProjectReferences: Record<string, ParsedTsconfigData>,
  workspaceRoot: string,
  project: ProjectContext,
  cache: InvocationCache
): {
  tsconfigPatterns: string[];
  /** Every referenced tsconfig in the chain, with the project owning it. */
  references: { configPath: string; ownerProject: ProjectContext }[];
} {
  const externalRefPaths = getDirectExternalReferences(
    tsConfig,
    internalProjectReferences,
    workspaceRoot,
    project,
    cache
  );

  // Collect unique tsconfig paths (relative to project root) from the
  // reference chain, seeded with the external refs.
  const uniqueRelPaths = new Set<string>();
  const visited = new Set<string>();
  const worklist: ReferenceExpansionEntry[] = [];

  for (const refConfigPath of externalRefPaths) {
    const refContext = getConfigContext(refConfigPath, workspaceRoot, cache);
    uniqueRelPaths.add(
      posixRelative(refContext.project.absolute, refConfigPath)
    );
    worklist.push({
      configPath: refConfigPath,
      ownerProject: refContext.project,
    });
  }

  for (let i = 0; i < worklist.length; i++) {
    const { configPath, ownerProject } = worklist[i];

    if (visited.has(configPath)) {
      continue;
    }
    visited.add(configPath);

    const expansion = getReferenceExpansion(
      configPath,
      ownerProject,
      workspaceRoot,
      cache
    );

    // Extended-config patterns follow the traversal's first-visit semantics.
    for (const extended of expansion.extendedConfigs) {
      if (visited.has(extended.configPath)) {
        continue;
      }

      uniqueRelPaths.add(extended.pattern);
      worklist.push({
        configPath: extended.configPath,
        ownerProject: extended.ownerProject,
      });
    }

    // Reference patterns are collected even when traversal already visited them.
    for (const ref of expansion.projectReferences) {
      if (ref.pattern !== undefined) {
        uniqueRelPaths.add(ref.pattern);
      }

      if (!visited.has(ref.configPath)) {
        worklist.push({
          configPath: ref.configPath,
          ownerProject: ref.ownerProject,
        });
      }
    }
  }

  return {
    tsconfigPatterns: Array.from(uniqueRelPaths).map(
      (relPath) => `^{projectRoot}/${relPath}`
    ),
    references: Array.from(
      getCheckedReferences(externalRefPaths, workspaceRoot, cache),
      ([configPath, ownerProject]) => ({
        configPath,
        ownerProject,
      })
    ),
  };
}

/** The external configs a config and its internal references point at. */
function getDirectExternalReferences(
  tsConfig: ParsedTsconfigData,
  internalProjectReferences: Record<string, ParsedTsconfigData>,
  workspaceRoot: string,
  project: ProjectContext,
  cache: InvocationCache
): string[] {
  const externalRefs: Record<string, ParsedTsconfigData> = {};

  // Collect direct external references from the root tsconfig
  resolveShallowExternalProjectReferences(
    tsConfig,
    workspaceRoot,
    project,
    cache,
    externalRefs
  );

  // Collect external references from internal project references
  for (const refTsConfig of Object.values(internalProjectReferences)) {
    resolveShallowExternalProjectReferences(
      refTsConfig,
      workspaceRoot,
      project,
      cache,
      externalRefs
    );
  }

  return Object.keys(externalRefs);
}

/**
 * Whether a config exists with hash-checked data. A config outside this entry
 * may hold data from an earlier run, so it is checked on first use.
 */
function isCheckedConfig(
  configPath: string,
  workspaceRoot: string,
  cache: InvocationCache
): boolean {
  const key = posixRelative(workspaceRoot, configPath);
  if (cache.entryConfigFiles.has(key)) {
    return true;
  }
  let exists = cache.checkedConfigs.get(key);
  if (exists === undefined) {
    exists = existsSync(configPath);
    if (exists) {
      readTsConfigAndCache(configPath, workspaceRoot, cache);
    }
    cache.checkedConfigs.set(key, exists);
  }
  return exists;
}

function getReferenceEdges(
  configPath: string,
  workspaceRoot: string,
  cache: InvocationCache
): ReferenceEdge[] {
  let edges = cache.referenceEdges.get(configPath);
  if (!edges) {
    edges = [];
    const addEdge = (path: string, isReference: boolean) => {
      if (!isCheckedConfig(path, workspaceRoot, cache)) {
        return;
      }
      const ownerProject = getConfigContext(path, workspaceRoot, cache).project;
      // The consumer's own extends walk covers workspace-root configs.
      if (isReference || (ownerProject.root && ownerProject.root !== '.')) {
        edges.push({ configPath: path, ownerProject, isReference });
      }
    };
    const tsConfig = retrieveTsConfigFromCache(
      configPath,
      workspaceRoot,
      cache
    );
    for (const { filePath } of tsConfig.extendedConfigFiles ?? []) {
      if (filePath) {
        addEdge(filePath, false);
      }
    }
    for (const { path } of tsConfig.projectReferences ?? []) {
      addEdge(
        path.endsWith('.json') ? path : join(path, 'tsconfig.json'),
        true
      );
    }
    cache.referenceEdges.set(configPath, edges);
  }
  return edges;
}

/**
 * The configs that `configPaths` reference, directly or through the configs
 * they extend or reference, with the project owning each.
 */
function getCheckedReferences(
  configPaths: string[],
  workspaceRoot: string,
  cache: InvocationCache
): Map<string, ProjectContext> {
  const references = new Map<string, ProjectContext>();
  const reached = new Set<string>();
  const worklist: string[] = [];
  const reach = (edge: ReferenceEdge) => {
    if (edge.isReference && !references.has(edge.configPath)) {
      references.set(edge.configPath, edge.ownerProject);
    }
    if (!reached.has(edge.configPath)) {
      reached.add(edge.configPath);
      worklist.push(edge.configPath);
    }
  };
  for (const configPath of configPaths) {
    if (isCheckedConfig(configPath, workspaceRoot, cache)) {
      reach({
        configPath,
        ownerProject: getConfigContext(configPath, workspaceRoot, cache)
          .project,
        isReference: true,
      });
    }
  }
  for (let i = 0; i < worklist.length; i++) {
    getReferenceEdges(worklist[i], workspaceRoot, cache).forEach(reach);
  }
  return references;
}

/**
 * A config and the configs it extends, with their file hashes. A referenced
 * config's merged options shape the inputs, so its extended configs count.
 */
function getConfigChain(
  configPath: string,
  workspaceRoot: string,
  cache: InvocationCache
): Map<string, string> {
  let chain = cache.configChains.get(configPath);
  if (!chain) {
    chain = new Map();
    for (const file of [
      configPath,
      ...getExtendedConfigFiles(
        retrieveTsConfigFromCache(configPath, workspaceRoot, cache),
        workspaceRoot,
        cache
      ).files,
    ]) {
      chain.set(file, getFileHash(file, workspaceRoot, cache));
    }
    cache.configChains.set(configPath, chain);
  }
  return chain;
}

/**
 * Returns a config's immediate `extends` and project-reference expansion for
 * the current owner, caching it for reuse within this invocation. Transitive
 * traversal, ordering, and visited checks remain with the caller.
 */
function getReferenceExpansion(
  configPath: string,
  ownerProject: ProjectContext,
  workspaceRoot: string,
  cache: InvocationCache
): ReferenceExpansion {
  const configKey = posixRelative(workspaceRoot, configPath);
  // Reference classification and relative patterns depend on the owner.
  const ownerKey = ownerProject.normalized;

  let ownerCache = cache.referenceExpansionCache.get(configKey);
  const cached = ownerCache?.get(ownerKey);
  if (cached) {
    return cached;
  }

  const expansion: ReferenceExpansion = {
    extendedConfigs: [],
    projectReferences: [],
  };
  const tsConfigData = tsConfigCacheData[configKey]?.data;

  if (tsConfigData) {
    // Walk `extends` chains for the visited tsconfig. tsc reads extended
    // configs while resolving project references, so the rel paths must be
    // emitted as inputs. Workspace-root files (no owning project) are skipped
    // — those are covered by the local project's own extends walk.
    for (const extended of tsConfigData.extendedConfigFiles ?? []) {
      if (!extended.filePath) {
        continue;
      }

      const extendedWsRelPath = posixRelative(workspaceRoot, extended.filePath);
      if (!tsConfigCacheData[extendedWsRelPath]) {
        continue;
      }

      const extendedContext = getConfigContext(
        extended.filePath,
        workspaceRoot,
        cache
      );
      if (
        extendedContext.project.root &&
        extendedContext.project.root !== '.'
      ) {
        expansion.extendedConfigs.push({
          configPath: extended.filePath,
          ownerProject: extendedContext.project,
          pattern: posixRelative(
            extendedContext.project.absolute,
            extended.filePath
          ),
        });
      }
    }

    for (const ref of tsConfigData.projectReferences ?? []) {
      let refPath = ref.path;
      if (!refPath.endsWith('.json')) {
        refPath = join(refPath, 'tsconfig.json');
      }

      // References absent from the invocation's tsconfig data remain ignored.
      const refWsRelPath = posixRelative(workspaceRoot, refPath);
      if (!tsConfigCacheData[refWsRelPath]) {
        continue;
      }

      const refContext = getConfigContext(refPath, workspaceRoot, cache);
      expansion.projectReferences.push({
        configPath: refPath,
        ownerProject: refContext.project,
        // Only references owned by this project contribute input patterns.
        pattern: isExternalProjectReference(
          refContext,
          ownerProject,
          workspaceRoot,
          cache
        )
          ? undefined
          : posixRelative(ownerProject.absolute, refPath),
      });
    }
  }

  ownerCache ??= new Map();
  ownerCache.set(ownerKey, expansion);
  cache.referenceExpansionCache.set(configKey, ownerCache);

  return expansion;
}

function isExternalProjectReference(
  refConfig: ConfigContext,
  project: ProjectContext,
  workspaceRoot: string,
  cache: InvocationCache
): boolean {
  const owner = cache.configOwners.get(refConfig.relativePath);
  if (owner !== undefined) {
    return owner !== project.normalized;
  }

  let currentPath = refConfig.dirname;

  if (relative(project.absolute, currentPath).startsWith('..')) {
    return true;
  }

  while (currentPath !== project.absolute) {
    if (
      existsSync(join(currentPath, 'package.json')) ||
      existsSync(join(currentPath, 'project.json'))
    ) {
      const owner = posixRelative(workspaceRoot, currentPath);
      cache.configOwners.set(refConfig.relativePath, owner);
      return owner !== project.normalized;
    }
    currentPath = dirname(currentPath);
  }

  return false;
}

function retrieveTsConfigFromCache(
  tsConfigPath: string,
  workspaceRoot: string,
  cache: InvocationCache
): ParsedTsconfigData {
  const relativePath = posixRelative(workspaceRoot, tsConfigPath);

  // we don't need to check the hash if it's in the cache, because we've already
  // checked it when we initially populated the cache
  return tsConfigCacheData[relativePath]
    ? tsConfigCacheData[relativePath].data
    : readTsConfigAndCache(tsConfigPath, workspaceRoot, cache);
}

function initializeTsConfigCache(
  configFilePaths: readonly string[],
  workspaceRoot: string,
  cache: InvocationCache
): void {
  if (!tsConfigCacheInitialized) {
    tsConfigCacheData = toAbsolutePaths(readTsConfigCacheData(), workspaceRoot);
    tsConfigCacheInitialized = true;
  }

  // ensure hashes are checked and the cache is invalidated and populated as needed
  for (const configFilePath of configFilePaths) {
    const fullConfigPath = join(workspaceRoot, configFilePath);
    readTsConfigAndCache(fullConfigPath, workspaceRoot, cache);
  }
}

function readTsConfigAndCache(
  tsConfigPath: string,
  workspaceRoot: string,
  cache: InvocationCache
): ParsedTsconfigData {
  const relativePath = posixRelative(workspaceRoot, tsConfigPath);
  const hash = getFileHash(tsConfigPath, workspaceRoot, cache);

  let extendedFilesHash: string;
  if (
    tsConfigCacheData[relativePath] &&
    tsConfigCacheData[relativePath].hash === hash
  ) {
    extendedFilesHash = getExtendedFilesHash(
      tsConfigCacheData[relativePath].data.extendedConfigFiles,
      workspaceRoot,
      cache
    );
    if (
      tsConfigCacheData[relativePath].extendedFilesHash === extendedFilesHash
    ) {
      return tsConfigCacheData[relativePath].data;
    }
  }

  const tsConfig = readTsConfig(tsConfigPath, workspaceRoot, cache);
  const extendedConfigFiles: ExtendedConfigFile[] = [];
  if (tsConfig.raw?.extends) {
    const extendsArray =
      typeof tsConfig.raw.extends === 'string'
        ? [tsConfig.raw.extends]
        : tsConfig.raw.extends;
    for (const extendsPath of extendsArray) {
      const extendedConfigFile = resolveExtendedTsConfigPath(
        extendsPath,
        dirname(tsConfigPath)
      );
      if (extendedConfigFile) {
        extendedConfigFiles.push(extendedConfigFile);
      }
    }
  }
  extendedFilesHash ??= getExtendedFilesHash(
    extendedConfigFiles,
    workspaceRoot,
    cache
  );

  tsConfigCacheData[relativePath] = {
    data: {
      options: tsConfig.options,
      projectReferences: tsConfig.projectReferences,
      raw: tsConfig.raw,
      extendedConfigFiles,
    },
    hash,
    extendedFilesHash,
  };

  return tsConfigCacheData[relativePath].data;
}

function getExtendedFilesHash(
  extendedConfigFiles: ExtendedConfigFile[],
  workspaceRoot: string,
  cache: InvocationCache
): string {
  if (!extendedConfigFiles.length) {
    return '';
  }

  // Create a stable cache key from sorted file paths
  const cacheKey = extendedConfigFiles
    .map((f) => f.filePath || f.externalPackage)
    .filter(Boolean)
    .sort()
    .join('|');

  if (cache.extendedFilesHashes.has(cacheKey)) {
    return cache.extendedFilesHashes.get(cacheKey)!;
  }

  const hashes: string[] = [];
  for (const extendedConfigFile of extendedConfigFiles) {
    if (extendedConfigFile.externalPackage) {
      hashes.push(extendedConfigFile.externalPackage);
    } else if (extendedConfigFile.filePath) {
      hashes.push(
        getFileHash(extendedConfigFile.filePath, workspaceRoot, cache)
      );
      hashes.push(
        getExtendedFilesHash(
          readTsConfigAndCache(
            extendedConfigFile.filePath,
            workspaceRoot,
            cache
          ).extendedConfigFiles,
          workspaceRoot,
          cache
        )
      );
    }
  }

  const hash = hashes.join('|');
  cache.extendedFilesHashes.set(cacheKey, hash);

  return hash;
}

function readTsConfig(
  tsConfigPath: string,
  workspaceRoot: string,
  cache: InvocationCache
): ParsedCommandLine {
  if (!ts) {
    ts = require(resolveTypescriptPath(workspaceRoot, workspaceRoot));
  }

  // Normalize to forward slashes for TypeScript compatibility on Windows.
  // TypeScript's parser normalizes paths inconsistently — diagnostics use
  // normalized paths but the source file retains the original, causing
  // assertion failures when backslashes are present.
  tsConfigPath = tsConfigPath.replaceAll('\\', '/');

  const tsSys: System = {
    ...ts.sys,
    readFile: (path) => readFile(path, workspaceRoot, cache),
    readDirectory: () => [],
  };
  const readResult = ts.readConfigFile(tsConfigPath, tsSys.readFile);

  // read with a custom host that won't read directories which is only used
  // to identify the filenames included in the program, which we won't use
  return ts.parseJsonConfigFileContent(
    readResult.config,
    tsSys,
    dirname(tsConfigPath)
  );
}

/**
 * Root package.json dependencies that install `typescript` under another name,
 * such as `"@typescript/native": "npm:typescript@^7"`. Peer dependencies are
 * left out. Yarn doesn't install the root's own peers, so a graph node with
 * that name can come from another dependency.
 */
function readRootTypeScriptAliases(workspaceRoot: string): string[] {
  const packageJsonPath = join(workspaceRoot, 'package.json');
  if (!existsSync(packageJsonPath)) {
    return [];
  }
  const packageJson = readJsonFile<PackageJson>(packageJsonPath);
  const catalogManager = getCatalogManager(workspaceRoot);
  const aliases = new Set<string>();
  for (const section of [
    'dependencies',
    'devDependencies',
    'optionalDependencies',
  ] as const) {
    for (const [name, specifier] of Object.entries(
      packageJson[section] ?? {}
    )) {
      const resolvedSpecifier = catalogManager?.isCatalogReference(specifier)
        ? catalogManager.resolveCatalogReference(workspaceRoot, name, specifier)
        : specifier;
      if (
        name !== 'typescript' &&
        resolvedSpecifier &&
        /^npm:typescript(@|$)/.test(resolvedSpecifier)
      ) {
        aliases.add(name);
      }
    }
  }
  return [...aliases].sort();
}

function normalizePluginOptions(
  pluginOptions: TscPluginOptions = {}
): NormalizedPluginOptions {
  const defaultCompiler = 'tsc';
  const compiler = pluginOptions.compiler ?? defaultCompiler;

  const defaultTypecheckTargetName = 'typecheck';
  const defaultTypecheckConfigName = 'tsconfig.json';
  let typecheck: NormalizedPluginOptions['typecheck'] = {
    configName: defaultTypecheckConfigName,
    targetName: defaultTypecheckTargetName,
  };
  if (pluginOptions.typecheck === false) {
    typecheck = false;
  } else if (
    pluginOptions.typecheck &&
    typeof pluginOptions.typecheck !== 'boolean'
  ) {
    typecheck = {
      configName:
        pluginOptions.typecheck.configName ?? defaultTypecheckConfigName,
      targetName:
        pluginOptions.typecheck.targetName ?? defaultTypecheckTargetName,
    };
  }

  const defaultBuildTargetName = 'build';
  const defaultBuildConfigName = 'tsconfig.lib.json';
  let build: NormalizedPluginOptions['build'] = {
    targetName: defaultBuildTargetName,
    configName: defaultBuildConfigName,
    buildDepsName: 'build-deps',
    watchDepsName: 'watch-deps',
    skipBuildCheck: false,
  };
  // Build target is not enabled by default
  if (!pluginOptions.build) {
    build = false;
  } else if (pluginOptions.build && typeof pluginOptions.build !== 'boolean') {
    build = {
      targetName: pluginOptions.build.targetName ?? defaultBuildTargetName,
      configName: pluginOptions.build.configName ?? defaultBuildConfigName,
      buildDepsName: pluginOptions.build.buildDepsName ?? 'build-deps',
      watchDepsName: pluginOptions.build.watchDepsName ?? 'watch-deps',
      skipBuildCheck: pluginOptions.build.skipBuildCheck ?? false,
    };
  }

  // These options go unquoted into the inferred targets' shell commands.
  if (compiler !== 'tsc' && compiler !== 'tsgo') {
    throw new Error(
      `The "compiler" option of @nx/js/typescript must be "tsc" or "tsgo", but got ${JSON.stringify(compiler)}.`
    );
  }
  for (const [option, configName] of [
    ['typecheck.configName', typecheck ? typecheck.configName : undefined],
    ['build.configName', build ? build.configName : undefined],
  ]) {
    if (configName !== undefined && !isShellSafeTsConfigName(configName)) {
      throw new Error(
        `The "${option}" option of @nx/js/typescript must be a file name like "tsconfig.lib.json", containing only letters, digits, ".", "_" and "-", but got ${JSON.stringify(configName)}.`
      );
    }
  }

  return {
    compiler,
    typecheck,
    build,
    verboseOutput: pluginOptions.verboseOutput ?? false,
  };
}

function resolveExtendedTsConfigPath(
  tsConfigPath: string,
  directory?: string
): ExtendedConfigFile | null {
  try {
    const resolvedPath = require.resolve(tsConfigPath, {
      paths: directory ? [directory] : undefined,
    });

    if (
      tsConfigPath.startsWith('.') ||
      !normalizePath(resolvedPath).includes('/node_modules/')
    ) {
      return { filePath: resolvedPath };
    }

    // parse the package from the tsconfig path
    const packageName = tsConfigPath.startsWith('@')
      ? tsConfigPath.split('/').slice(0, 2).join('/')
      : tsConfigPath.split('/')[0];

    return { filePath: resolvedPath, externalPackage: packageName };
  } catch {
    return null;
  }
}

function getFileHash(
  filePath: string,
  workspaceRoot: string,
  cache: InvocationCache
): string {
  const relativePath = posixRelative(workspaceRoot, filePath);
  if (!cache.fileHashes[relativePath]) {
    const content = readFile(filePath, workspaceRoot, cache);
    cache.fileHashes[relativePath] = hashArray([content ?? '<missing>']);
  }

  return cache.fileHashes[relativePath];
}

/**
 * Returns `undefined` for a missing file, as `ts.sys.readFile` does, so a
 * tsconfig extending a deleted file is reported by TypeScript instead of
 * throwing.
 */
function readFile(
  filePath: string,
  workspaceRoot: string,
  cache: InvocationCache
): string | undefined {
  const relativePath = posixRelative(workspaceRoot, filePath);
  if (!(relativePath in cache.rawFiles)) {
    cache.rawFiles[relativePath] = existsSync(filePath)
      ? readFileSync(filePath, 'utf8')
      : undefined;
  }

  return cache.rawFiles[relativePath];
}

function toAbsolutePaths(
  cache: Record<string, TsconfigCacheData>,
  workspaceRoot: string
): Record<string, TsconfigCacheData> {
  const updatedCache: Record<string, TsconfigCacheData> = {};
  for (const [key, { data, extendedFilesHash, hash }] of Object.entries(
    cache
  )) {
    const raw: Record<string, unknown> = {
      nx: { addTypecheckTarget: data.raw?.['nx']?.addTypecheckTarget },
    };
    if (data.raw?.include) {
      raw.include = data.raw.include;
    }
    if (data.raw?.exclude) {
      raw.exclude = data.raw.exclude;
    }
    if (data.raw?.files) {
      raw.files = data.raw.files;
    }
    updatedCache[key] = {
      data: {
        options: {
          noEmit: data.options.noEmit,
          allowJs: data.options.allowJs,
          resolveJsonModule: data.options.resolveJsonModule,
          emitDeclarationOnly: data.options.emitDeclarationOnly,
          declarationMap: data.options.declarationMap,
        },
        raw,
        extendedConfigFiles: data.extendedConfigFiles,
      },
      extendedFilesHash,
      hash,
    };
    // '' is a valid cached path (the workspace root), so check for undefined
    if (data.options.rootDir !== undefined) {
      updatedCache[key].data.options.rootDir = join(
        workspaceRoot,
        data.options.rootDir
      );
    }
    if (data.options.outDir !== undefined) {
      updatedCache[key].data.options.outDir = join(
        workspaceRoot,
        data.options.outDir
      );
    }
    if (data.options.outFile !== undefined) {
      updatedCache[key].data.options.outFile = join(
        workspaceRoot,
        data.options.outFile
      );
    }
    if (data.options.tsBuildInfoFile !== undefined) {
      updatedCache[key].data.options.tsBuildInfoFile = join(
        workspaceRoot,
        data.options.tsBuildInfoFile
      );
    }
    if (data.extendedConfigFiles.length) {
      updatedCache[key].data.extendedConfigFiles.forEach((file) => {
        file.filePath = join(workspaceRoot, file.filePath);
      });
    }
    if (data.projectReferences) {
      updatedCache[key].data.projectReferences = data.projectReferences.map(
        (ref) => ({ ...ref, path: join(workspaceRoot, ref.path) })
      );
    }
  }

  return updatedCache;
}

function toRelativePaths(
  cache: Record<string, TsconfigCacheData>,
  workspaceRoot: string
): Record<string, TsconfigCacheData> {
  const updatedCache: Record<string, TsconfigCacheData> = {};
  for (const [key, { data, extendedFilesHash, hash }] of Object.entries(
    cache
  )) {
    const raw: Record<string, unknown> = {
      nx: { addTypecheckTarget: data.raw?.['nx']?.addTypecheckTarget },
    };
    if (data.raw?.include) {
      raw.include = data.raw.include;
    }
    if (data.raw?.exclude) {
      raw.exclude = data.raw.exclude;
    }
    if (data.raw?.files) {
      raw.files = data.raw.files;
    }
    updatedCache[key] = {
      data: {
        options: {
          noEmit: data.options.noEmit,
          allowJs: data.options.allowJs,
          resolveJsonModule: data.options.resolveJsonModule,
          emitDeclarationOnly: data.options.emitDeclarationOnly,
          declarationMap: data.options.declarationMap,
        },
        raw,
        extendedConfigFiles: data.extendedConfigFiles,
      },
      extendedFilesHash,
      hash,
    };
    if (data.options.rootDir) {
      updatedCache[key].data.options.rootDir = toCachedPath(
        workspaceRoot,
        data.options.rootDir
      );
    }
    if (data.options.outDir) {
      updatedCache[key].data.options.outDir = toCachedPath(
        workspaceRoot,
        data.options.outDir
      );
    }
    if (data.options.outFile) {
      updatedCache[key].data.options.outFile = toCachedPath(
        workspaceRoot,
        data.options.outFile
      );
    }
    if (data.options.tsBuildInfoFile) {
      updatedCache[key].data.options.tsBuildInfoFile = toCachedPath(
        workspaceRoot,
        data.options.tsBuildInfoFile
      );
    }
    if (data.extendedConfigFiles.length) {
      updatedCache[key].data.extendedConfigFiles.forEach((file) => {
        file.filePath = posixRelative(workspaceRoot, file.filePath);
      });
    }
    if (data.projectReferences) {
      updatedCache[key].data.projectReferences = data.projectReferences.map(
        (ref) => ({
          ...ref,
          path: posixRelative(workspaceRoot, ref.path),
        })
      );
    }
  }

  return updatedCache;
}

function posixRelative(workspaceRoot: string, path: string): string {
  return normalizePath(relative(workspaceRoot, path));
}

// relative() returns '' for the workspace root, which is falsy like an unset option
function toCachedPath(workspaceRoot: string, path: string): string {
  return posixRelative(workspaceRoot, path) || '.';
}
