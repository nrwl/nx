import {
  type CreateNodesContext,
  createNodesFromFiles,
  type CreateNodesResult,
  type CreateNodes,
} from '@nx/devkit/create-nodes';
import { quoteShellArg } from '@nx/devkit/internals/child-process';
import { calculateHashesForCreateNodes } from '@nx/devkit/internals/create-nodes';
import { combineGlobPatterns } from '@nx/devkit/internals/globs';
import { hashObject } from '@nx/devkit/internals/hash';
import { getLockFileName } from '@nx/devkit/internals/lock-file-name';
import {
  PluginCache,
  workspaceDataDirectory,
} from '@nx/devkit/internals/plugin-cache';
import { globWithWorkspaceContext } from '@nx/devkit/internals/workspace-context';
import {
  detectPackageManager,
  getPackageManagerCommand,
} from '@nx/devkit/package-manager';
import { escapeGlob } from '@nx/devkit/path';
import type { TargetConfiguration } from '@nx/devkit/project-configuration';
import {
  getRootTsConfigFileName,
  walkTsconfigExtendsChain,
  type RawTsconfigJsonCache,
} from '@nx/js/internals/tsconfig';
import type { ESLint as ESLintType } from 'eslint';
import { existsSync } from 'node:fs';
import { relative as nativeRelative, sep as nativeSep } from 'node:path';
import { basename, dirname, join, normalize, sep } from 'node:path/posix';
import {
  BASE_ESLINT_CONFIG_FILENAMES,
  baseEsLintConfigFile,
  ESLINT_CONFIG_FILENAMES,
  isFlatConfig,
} from '../utils/config-file';
import { resolveESLintClass } from '../utils/resolve-eslint-class';

export interface EslintPluginOptions {
  targetName?: string;
  extensions?: string[];
  cwd?: 'projectRoot' | 'workspaceRoot';
}

type NormalizedEslintPluginOptions = EslintPluginOptions & {
  targetName: string;
  extensions: string[];
};

const DEFAULT_EXTENSIONS = [
  'ts',
  'cts',
  'mts',
  'tsx',
  'js',
  'cjs',
  'mjs',
  'jsx',
  'html',
  'vue',
];
const PROJECT_CONFIG_FILENAMES = ['project.json', 'package.json'];
const ESLINT_CONFIG_GLOB_V2 = combineGlobPatterns([
  ...ESLINT_CONFIG_FILENAMES.map((f) => `**/${f}`),
  ...PROJECT_CONFIG_FILENAMES.map((f) => `**/${f}`),
]);

type EslintProjects = CreateNodesResult['projects'];

const internalCreateNodesV2 = async (
  ESLint: typeof ESLintType,
  configFilePath: string,
  options: NormalizedEslintPluginOptions,
  context: CreateNodesContext,
  projectRootsByEslintRoots: Map<string, string[]>,
  lintableFilesPerProjectRoot: Map<string, string[]>,
  tsconfigChainsByProjectRoot: Map<string, string[]>,
  projectsCache: PluginCache<EslintProjects>,
  hashByRoot: Map<string, string>,
  pmc: ReturnType<typeof getPackageManagerCommand>
): Promise<CreateNodesResult> => {
  const configDir = dirname(configFilePath);

  const runsFromWorkspaceRoot = options.cwd === 'workspaceRoot';
  const eslintConfigs = getEslintConfigs(configFilePath, context.workspaceRoot);
  const lintCwd = (projectRoot: string) =>
    runsFromWorkspaceRoot ? '.' : projectRoot;
  // ESLint 9 looks up a flat config from its cwd only, so a nested one is
  // passed explicitly.
  const lintConfigFile =
    runsFromWorkspaceRoot && configDir !== '.' && isFlatConfig(configFilePath)
      ? configFilePath
      : undefined;
  let sharedEslint: Promise<ESLintType>;
  const getEslint = (projectRoot: string): Promise<ESLintType> => {
    if (
      !runsFromWorkspaceRoot &&
      existsSync(join(context.workspaceRoot, projectRoot, '.eslintignore'))
    ) {
      return Promise.resolve(
        new ESLint({ cwd: join(context.workspaceRoot, projectRoot) })
      );
    }
    sharedEslint ??= createSharedEslint(
      ESLint,
      context.workspaceRoot,
      runsFromWorkspaceRoot ? '.' : configDir,
      lintConfigFile
    );
    return sharedEslint;
  };

  // Collect each project root's contribution in parallel, but write
  // them into `projects` afterwards in input order so insertion order
  // (and therefore downstream merge order) is deterministic. Mutating
  // `projects` from inside `Promise.all` would order keys by which
  // async branch resolves first.
  const orderedProjectRoots = projectRootsByEslintRoots.get(configDir) ?? [];
  const contributions = await Promise.all(
    orderedProjectRoots.map(async (projectRoot) => {
      const hash = hashByRoot.get(projectRoot);
      if (hash === undefined) {
        throw new Error(`No hash was computed for "${projectRoot}".`);
      }

      const cached = projectsCache.get(hash);
      if (cached) {
        return cached;
      }

      let hasNonIgnoredLintableFiles = false;
      if (
        configDir !== projectRoot ||
        projectRoot === '.' ||
        runsFromWorkspaceRoot
      ) {
        const eslint = await getEslint(projectRoot);
        for (const file of lintableFilesPerProjectRoot.get(projectRoot) ?? []) {
          if (
            !(await eslint.isPathIgnored(join(context.workspaceRoot, file)))
          ) {
            hasNonIgnoredLintableFiles = true;
            break;
          }
        }
      } else {
        hasNonIgnoredLintableFiles = true;
      }

      if (!hasNonIgnoredLintableFiles) {
        // No lintable files in the project, store in the cache and skip further processing
        projectsCache.set(hash, {});
        return null;
      }

      const project = getProjectUsingESLintConfig(
        eslintConfigs,
        projectRoot,
        lintCwd(projectRoot),
        lintConfigFile,
        options,
        context,
        pmc,
        tsconfigChainsByProjectRoot.get(projectRoot) ?? []
      );

      if (project) {
        const entry = { [projectRoot]: project };
        // Store project into the cache
        projectsCache.set(hash, entry);
        return entry;
      }

      // No project found, store in the cache
      projectsCache.set(hash, {});
      return null;
    })
  );

  const projects: CreateNodesResult['projects'] = {};
  for (const contribution of contributions) {
    if (contribution) {
      Object.assign(projects, contribution);
    }
  }

  return {
    projects,
  };
};

export const createNodes: CreateNodes<EslintPluginOptions> = [
  ESLINT_CONFIG_GLOB_V2,
  async (configFiles, rawOptions, context) => {
    const options = normalizeOptions(rawOptions);
    const pmc = getPackageManagerCommand(
      detectPackageManager(context.workspaceRoot)
    );
    const optionsHash = hashObject(options);
    const cachePath = join(
      workspaceDataDirectory,
      `eslint-${optionsHash}.hash`
    );
    const targetsCache = new PluginCache<EslintProjects>(cachePath);

    const { eslintConfigFiles, projectRoots, projectRootsByEslintRoots } =
      splitConfigFiles(
        withAncestorEslintConfigs(configFiles, context.workspaceRoot)
      );
    const lintableFilesPerProjectRoot = await collectLintableFilesByProjectRoot(
      projectRoots,
      options,
      context
    );
    const tsconfigChainsByProjectRoot = collectTsconfigChainsByProjectRoot(
      projectRoots,
      context.workspaceRoot
    );
    const lockFilePattern = getLockFileName(
      detectPackageManager(context.workspaceRoot)
    );
    const configDirectories = eslintConfigFiles.map((config) =>
      normalize(dirname(config))
    );
    const hashes = await calculateHashesForCreateNodes(
      projectRoots,
      options,
      context,
      projectRoots.map((root) => {
        const normalizedRoot = normalize(root);
        const prefix = normalizedRoot.endsWith(sep)
          ? normalizedRoot
          : normalizedRoot + sep;
        const descendantConfigs = eslintConfigFiles.filter(
          (_, index) =>
            root === '.' || configDirectories[index].startsWith(prefix)
        );
        const ignoreFiles = new Set([join(root, '.eslintignore')]);
        if (options.cwd === 'workspaceRoot') {
          ignoreFiles.add('.eslintignore');
        }
        return [
          ...descendantConfigs,
          ...ignoreFiles,
          lockFilePattern,
          ...(tsconfigChainsByProjectRoot.get(root) ?? []),
        ];
      })
    );
    const hashByRoot = new Map<string, string>(
      projectRoots.map((r, i) => [r, hashes[i]])
    );
    try {
      if (eslintConfigFiles.length === 0) {
        return [];
      }
      // Determine flat vs legacy from root config, matching ESLint's own
      // behavior (find-up from cwd). Nested .eslintrc.* files are irrelevant
      // when a root flat config exists. Prefer flat config at root when both
      // flat and legacy root configs coexist (e.g., mid-migration).
      const rootConfigs = eslintConfigFiles.filter((f) => dirname(f) === '.');
      const rootConfig = rootConfigs.find(isFlatConfig) ?? rootConfigs[0];
      const ESLint = await resolveESLintClass({
        useFlatConfigOverrideVal: isFlatConfig(
          rootConfig ?? eslintConfigFiles[0]
        ),
      });
      return await createNodesFromFiles(
        (configFile, _, context) =>
          internalCreateNodesV2(
            ESLint,
            configFile,
            options,
            context,
            projectRootsByEslintRoots,
            lintableFilesPerProjectRoot,
            tsconfigChainsByProjectRoot,
            targetsCache,
            hashByRoot,
            pmc
          ),
        eslintConfigFiles,
        options,
        context
      );
    } finally {
      targetsCache.writeToDisk();
    }
  },
];

export const createNodesV2 = createNodes;

/**
 * An `include` that scopes the plugin to some projects leaves out the configs
 * in their parent directories, which those projects lint with.
 */
function withAncestorEslintConfigs(
  configFiles: readonly string[],
  workspaceRoot: string
): readonly string[] {
  const included = new Set(configFiles);
  const visited = new Set<string>();
  const ancestorConfigsByDir: string[][] = [];
  for (const configFile of configFiles) {
    let dir = dirname(configFile);
    while (dir !== '.') {
      dir = dirname(dir);
      if (visited.has(dir)) {
        break;
      }
      visited.add(dir);
      const dirConfigs = ESLINT_CONFIG_FILENAMES.map((file) =>
        join(dir, file)
      ).filter(
        (config) =>
          !included.has(config) && existsSync(join(workspaceRoot, config))
      );
      if (dirConfigs.length !== 0) {
        ancestorConfigsByDir.push(dirConfigs);
      }
    }
  }
  // parents first; within a directory a flat config follows an eslintrc, so
  // its result wins as it does for an unscoped registration
  return ancestorConfigsByDir.length === 0
    ? configFiles
    : [...ancestorConfigsByDir.reverse().flat(), ...configFiles];
}

async function createSharedEslint(
  ESLint: typeof ESLintType,
  workspaceRoot: string,
  cwd: string,
  overrideConfigFile: string | undefined
): Promise<ESLintType> {
  if (!overrideConfigFile) {
    return new ESLint({ cwd: join(workspaceRoot, cwd) });
  }
  // The flat class: a legacy root config selects the eslintrc one.
  const FlatESLint = await resolveESLintClass({
    useFlatConfigOverrideVal: true,
  });
  return new FlatESLint({
    cwd: join(workspaceRoot, cwd),
    overrideConfigFile: join(workspaceRoot, overrideConfigFile),
  });
}

function splitConfigFiles(configFiles: readonly string[]): {
  eslintConfigFiles: string[];
  projectRoots: string[];
  projectRootsByEslintRoots: Map<string, string[]>;
} {
  const eslintConfigFiles: string[] = [];
  const projectRoots = new Set<string>();

  for (const configFile of configFiles) {
    if (PROJECT_CONFIG_FILENAMES.includes(basename(configFile))) {
      projectRoots.add(dirname(configFile));
    } else {
      eslintConfigFiles.push(configFile);
    }
  }

  const uniqueProjectRoots = Array.from(projectRoots);
  const projectRootsByEslintRoots = groupProjectRootsByEslintRoots(
    eslintConfigFiles,
    uniqueProjectRoots
  );

  return {
    eslintConfigFiles,
    projectRoots: uniqueProjectRoots,
    projectRootsByEslintRoots,
  };
}

function groupProjectRootsByEslintRoots(
  eslintConfigFiles: string[],
  projectRoots: string[]
): Map<string, string[]> {
  const projectRootsByEslintRoots = new Map<string, string[]>();
  for (const eslintConfig of eslintConfigFiles) {
    projectRootsByEslintRoots.set(dirname(eslintConfig), []);
  }

  for (const projectRoot of projectRoots) {
    const eslintRoot = getRootForDirectory(
      projectRoot,
      projectRootsByEslintRoots
    );
    const eslintRootProjects =
      eslintRoot && projectRootsByEslintRoots.get(eslintRoot);
    if (eslintRootProjects) {
      eslintRootProjects.push(projectRoot);
    }
  }

  return projectRootsByEslintRoots;
}

/**
 * For each project root that has a `tsconfig.json`, resolves its `extends`
 * chain and returns the workspace-relative paths of every reachable file
 * that lives OUTSIDE the project root. Files inside the project root are
 * already covered by `default` (`{projectRoot}/**\/*`); files resolved
 * inside `node_modules` are invalidated via the lockfile; files that
 * escape the workspace cannot be expressed as `{workspaceRoot}/...`.
 *
 * Root projects (`.`) are skipped — everything reachable from a root
 * project's tsconfig is inside the project root by definition.
 */
function collectTsconfigChainsByProjectRoot(
  projectRoots: string[],
  workspaceRoot: string
): Map<string, string[]> {
  const jsonCache: RawTsconfigJsonCache = new Map();
  const result = new Map<string, string[]>();

  // The root tsconfig (tsconfig.base.json or tsconfig.json) is already
  // handled by the native selective hasher (TsConfiguration hash
  // instruction) which only hashes the path aliases relevant to each
  // project.  Adding it as an explicit file input would bypass that
  // optimization and cause every project to be affected on any change.
  const rootTsConfigName = getRootTsConfigFileName();

  for (const projectRoot of projectRoots) {
    if (projectRoot === '.') continue;
    const tsconfigPath = join(projectRoot, 'tsconfig.json');
    if (!existsSync(join(workspaceRoot, tsconfigPath))) continue;

    const outside: string[] = [];
    const projectPrefix = `${projectRoot}/`;
    walkTsconfigExtendsChain(
      join(workspaceRoot, tsconfigPath),
      (absolutePath) => {
        const wsRelative = nativeRelative(workspaceRoot, absolutePath)
          .split(nativeSep)
          .join('/');
        if (wsRelative.startsWith('../') || wsRelative === '..') {
          return 'continue'; // escapes workspace
        }
        if (
          wsRelative.startsWith('node_modules/') ||
          wsRelative.includes('/node_modules/')
        ) {
          return 'continue'; // external package, lockfile invalidates
        }
        if (
          wsRelative === projectRoot ||
          wsRelative.startsWith(projectPrefix)
        ) {
          return 'continue'; // inside project root, covered by `default`
        }
        if (wsRelative === rootTsConfigName) {
          return 'continue'; // handled by native selective hasher
        }
        outside.push(wsRelative);
        return 'continue';
      },
      { jsonCache }
    );
    result.set(projectRoot, outside);
  }
  return result;
}

async function collectLintableFilesByProjectRoot(
  projectRoots: string[],
  options: NormalizedEslintPluginOptions,
  context: CreateNodesContext
): Promise<Map<string, string[]>> {
  const lintableFilesPerProjectRoot = new Map<string, string[]>();

  const lintableFiles = await globWithWorkspaceContext(context.workspaceRoot, [
    `**/*.{${options.extensions.join(',')}}`,
  ]);

  for (const projectRoot of projectRoots) {
    lintableFilesPerProjectRoot.set(projectRoot, []);
  }

  for (const file of lintableFiles) {
    const projectRoot = getRootForDirectory(
      dirname(file),
      lintableFilesPerProjectRoot
    );
    const projectFiles =
      projectRoot && lintableFilesPerProjectRoot.get(projectRoot);
    if (projectFiles) {
      projectFiles.push(file);
    }
  }

  return lintableFilesPerProjectRoot;
}

function getRootForDirectory(
  directory: string,
  roots: Map<string, string[]>
): string | null {
  let currentPath = normalize(directory);

  while (currentPath !== dirname(currentPath)) {
    if (roots.has(currentPath)) {
      return currentPath;
    }
    currentPath = dirname(currentPath);
  }

  return roots.has(currentPath) ? currentPath : null;
}

function getEslintConfigs(
  configFilePath: string,
  workspaceRoot: string
): string[] {
  const rootEslintConfig = [
    baseEsLintConfigFile,
    ...BASE_ESLINT_CONFIG_FILENAMES,
    ...ESLINT_CONFIG_FILENAMES,
  ].find((f) => existsSync(join(workspaceRoot, f)));

  const eslintConfigs = [configFilePath];
  if (rootEslintConfig && !eslintConfigs.includes(rootEslintConfig)) {
    eslintConfigs.unshift(rootEslintConfig);
  }
  return eslintConfigs;
}

function getProjectUsingESLintConfig(
  eslintConfigs: string[],
  projectRoot: string,
  lintCwd: string,
  lintConfigFile: string | undefined,
  options: NormalizedEslintPluginOptions,
  context: CreateNodesContext,
  pmc: ReturnType<typeof getPackageManagerCommand>,
  tsconfigChainOutsideProjectRoot: string[]
): NonNullable<CreateNodesResult['projects']>[string] | null {
  // Add a lint target for each child project without an eslint config, with the root level config as an input
  const standaloneSrcPath = getStandaloneSrcPath(
    projectRoot,
    context.workspaceRoot
  );
  if (projectRoot === '.' && !standaloneSrcPath) {
    return null;
  }

  return {
    targets: buildEslintTargets(
      eslintConfigs,
      projectRoot,
      lintCwd,
      lintConfigFile,
      context.workspaceRoot,
      options,
      pmc,
      standaloneSrcPath,
      tsconfigChainOutsideProjectRoot
    ),
  };
}

export function getStandaloneSrcPath(
  projectRoot: string,
  workspaceRoot: string
): string | undefined {
  if (
    projectRoot !== '.' ||
    !existsSync(join(workspaceRoot, projectRoot, 'package.json'))
  ) {
    return undefined;
  }
  if (existsSync(join(workspaceRoot, projectRoot, 'src'))) {
    return 'src';
  }
  if (existsSync(join(workspaceRoot, projectRoot, 'lib'))) {
    return 'lib';
  }
  return undefined;
}

// ESLint resolves `--output-file`, or its short form `-o`, from the cwd
// run-commands runs it in. `o` comes first so a command-line `-o` overrides
// the `output-file` the converter writes, since ESLint keeps the last flag
export const lintReportOutput =
  '{options.cwd ?? .}/{options.o ?? options.output-file}';

export function getLintCommand(
  projectRoot: string,
  standaloneSrcPath: string | undefined,
  lintCwd = projectRoot,
  configFile?: string
): string {
  if (projectRoot === '.') {
    return `eslint ${standaloneSrcPath ? `./${standaloneSrcPath}` : '.'}`;
  }
  if (lintCwd === projectRoot) {
    return 'eslint .';
  }
  return `eslint ${quoteShellArg(projectRoot)}${
    configFile ? ` --config ${quoteShellArg(configFile)}` : ''
  }`;
}

function buildEslintTargets(
  eslintConfigs: string[],
  projectRoot: string,
  lintCwd: string,
  lintConfigFile: string | undefined,
  workspaceRoot: string,
  options: NormalizedEslintPluginOptions,
  pmc: ReturnType<typeof getPackageManagerCommand>,
  standaloneSrcPath?: string,
  tsconfigChainOutsideProjectRoot: string[] = []
) {
  const targets: Record<string, TargetConfiguration> = {};

  const targetConfig: TargetConfiguration = {
    command: getLintCommand(
      projectRoot,
      standaloneSrcPath,
      lintCwd,
      lintConfigFile
    ),
    cache: true,
    options: {
      cwd: lintCwd,
    },
    inputs: [
      'default',
      // Certain lint rules can be impacted by changes to dependencies
      '^default',
      // ESLint finds its config files by name, so a run recorded before one
      // existed never read it. `always` keeps them in the hash under Ultracache;
      // a config added later is inferred here and changes the hash.
      ...eslintConfigs.map((config) => ({
        fileset: `{workspaceRoot}/${escapeGlob(config)}`,
        always: true,
      })),
      ...(existsSync(join(workspaceRoot, lintCwd, '.eslintignore'))
        ? [
            {
              fileset: `{workspaceRoot}/${escapeGlob(
                join(lintCwd, '.eslintignore')
              )}`,
              always: true,
            },
          ]
        : []),
      // Tsconfig files reached via `extends` that live outside the project
      // root — declared so the cache invalidates on upstream changes.
      ...tsconfigChainOutsideProjectRoot.map(
        (file) => `{workspaceRoot}/${escapeGlob(file)}`
      ),
      '{workspaceRoot}/tools/eslint-rules/**/*',
      { externalDependencies: ['eslint'] },
    ],
    outputs: [lintReportOutput],
    metadata: {
      technologies: ['eslint'],
      description: 'Runs ESLint on project',
      help: {
        command: `${pmc.exec} eslint --help`,
        example: {
          options: {
            'max-warnings': 0,
          },
        },
      },
    },
  };

  // Supported ESLint versions (v9+) default to flat config, so only set the env
  // var when the workspace still uses eslintrc, to force the legacy loader.
  const useFlatConfig = eslintConfigs.some((config) => isFlatConfig(config));
  if (!useFlatConfig) {
    targetConfig.options.env = {
      ESLINT_USE_FLAT_CONFIG: 'false',
    };
  }

  targets[options.targetName] = targetConfig;

  return targets;
}

function normalizeOptions(
  options: EslintPluginOptions | undefined
): NormalizedEslintPluginOptions {
  const normalizedOptions: NormalizedEslintPluginOptions = {
    targetName: options?.targetName ?? 'lint',
    extensions: DEFAULT_EXTENSIONS,
  };
  if (options?.cwd) {
    normalizedOptions.cwd = options.cwd;
  }

  // Normalize user input for extensions (strip leading . characters)
  if (Array.isArray(options?.extensions)) {
    normalizedOptions.extensions = options.extensions.map((f) =>
      f.replace(/^\.+/, '')
    );
  }

  return normalizedOptions;
}
