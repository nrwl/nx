import {
  type CreateNodes,
  createNodesFromFiles,
  type CreateNodesContext,
} from '@nx/devkit/create-nodes';
import {
  calculateHashesForCreateNodes,
  getNamedInputs,
} from '@nx/devkit/internals/create-nodes';
import { getLatestCommitSha } from '@nx/devkit/internals/git';
import { hashObject } from '@nx/devkit/internals/hash';
import {
  PluginCache,
  workspaceDataDirectory,
} from '@nx/devkit/internals/plugin-cache';
import { readJsonFile } from '@nx/devkit/json';
import { workspaceRoot } from '@nx/devkit/path';
import type {
  ProjectConfiguration,
  TargetConfiguration,
} from '@nx/devkit/project-configuration';
import { existsSync } from 'fs';
import { dirname, join } from 'path';
import { interpolateObject } from '../utils/interpolate-pattern';

export interface DockerTargetOptions {
  name: string;
  args?: string[];
  env?: Record<string, string>;
  envFile?: string;
  cwd?: string;
  /**
   * Skip adding the default `--tag` argument to the Docker build command.
   * When set to `true`, you must provide your own tag via the `args` property.
   *
   * **Important:** Setting this to `true` opts out of Nx Release support for this project.
   * The automatic versioning and publishing features of `nx release` will not work
   * with Docker projects that have `skipDefaultTag` enabled.
   *
   * @default false
   */
  skipDefaultTag?: boolean;
  configurations?: Record<
    string,
    Omit<DockerTargetOptions, 'configurations' | 'name'>
  >;
}

export interface DockerPluginOptions {
  buildTarget?: string | DockerTargetOptions;
  runTarget?: string | DockerTargetOptions;
}

interface NormalizedDockerPluginOptions {
  buildTarget: DockerTargetOptions;
  runTarget: DockerTargetOptions;
}

type DockerTargets = Pick<ProjectConfiguration, 'targets' | 'metadata'>;

const dockerfileGlob = '**/Dockerfile';

export const createNodes: CreateNodes<DockerPluginOptions> = [
  dockerfileGlob,
  async (configFilePaths, options, context) => {
    const optionsHash = hashObject(options);
    const cachePath = join(
      workspaceDataDirectory,
      `docker-${optionsHash}.hash`
    );
    const targetsCache = new PluginCache<DockerTargets>(cachePath);
    const projectRoots = configFilePaths.map((c) => dirname(c));
    const normalizedOptions = normalizePluginOptions(options);
    // TODO(colum): investigate hashing only the dockerfile
    const hashes = await calculateHashesForCreateNodes(
      projectRoots,
      normalizedOptions,
      context
    );
    try {
      return await createNodesFromFiles(
        (configFile, _, context, idx) =>
          createNodesInternal(
            configFile,
            hashes[idx] + configFile,
            normalizedOptions,
            context,
            targetsCache
          ),
        configFilePaths,
        options,
        context
      );
    } finally {
      targetsCache.writeToDisk();
    }
  },
];

/**
 * @deprecated Use {@link createNodes} instead. This will be removed in Nx 24.
 */
export const createNodesV2 = createNodes;

async function createNodesInternal(
  configFilePath: string,
  hash: string,
  normalizedOptions: NormalizedDockerPluginOptions,
  context: CreateNodesContext,
  targetsCache: PluginCache<DockerTargets>
) {
  const projectRoot = dirname(configFilePath);

  let dockerTargets = targetsCache.get(hash);
  if (!dockerTargets) {
    dockerTargets = await createDockerTargets(
      projectRoot,
      normalizedOptions,
      context
    );
    targetsCache.set(hash, dockerTargets);
  }

  const { targets, metadata } = dockerTargets;

  return {
    projects: {
      [projectRoot]: {
        root: projectRoot,
        targets,
        metadata,
      },
    },
  };
}

function interpolateDockerTargetOptions(
  options: DockerTargetOptions,
  projectRoot: string,
  imageRef: string,
  context: CreateNodesContext
): DockerTargetOptions {
  let commitSha: string | null | undefined;
  const getCommitSha = () => {
    if (commitSha === undefined) {
      commitSha = getLatestCommitSha();
    }
    return commitSha;
  };
  const projectName = getProjectName(projectRoot, context.workspaceRoot);

  const tokens = {
    projectRoot,
    projectName,
    imageRef,
    currentDate: new Date(),
    get commitSha() {
      return getCommitSha();
    },
    get shortCommitSha() {
      const sha = getCommitSha();
      return sha ? sha.slice(0, 7) : null;
    },
  };

  return interpolateObject(options, tokens);
}

export function getProjectNameFromPath(
  projectRoot: string,
  workspaceRoot: string
): string {
  const root = projectRoot === '.' ? workspaceRoot : projectRoot;
  // Docker image names allow only these characters, and the name goes unquoted
  // into the inferred targets' shell commands.
  const normalized = root
    .replace(/^[\\/]/, '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-');
  return normalized.length > 128 ? normalized.slice(-128) : normalized;
}

function getProjectName(projectRoot: string, workspaceRoot: string): string {
  const projectJsonPath = join(workspaceRoot, projectRoot, 'project.json');
  if (existsSync(projectJsonPath)) {
    const projectJson = readJsonFile(projectJsonPath);
    if (projectJson.name) {
      return projectJson.name;
    }
  }

  const packageJsonPath = join(workspaceRoot, projectRoot, 'package.json');
  if (existsSync(packageJsonPath)) {
    const packageJson = readJsonFile(packageJsonPath);
    if (packageJson.name) {
      return packageJson.name;
    }
  }

  return getProjectNameFromPath(projectRoot, workspaceRoot);
}

function buildTargetOptions(
  interpolatedTarget: DockerTargetOptions,
  projectRoot: string,
  imageRef: string,
  isRunTarget = false
): Record<string, any> {
  const options: Record<string, any> = {
    cwd: interpolatedTarget.cwd ?? projectRoot,
  };

  if (isRunTarget) {
    // Run target doesn't have default args
    if (interpolatedTarget.args) {
      options.args = interpolatedTarget.args;
    }
  } else {
    // Build target includes --tag default unless skipDefaultTag is true
    if (interpolatedTarget.skipDefaultTag) {
      options.args = interpolatedTarget.args ?? [];
    } else {
      options.args = [`--tag ${imageRef}`, ...(interpolatedTarget.args ?? [])];
    }
  }

  if (interpolatedTarget.env) {
    options.env = interpolatedTarget.env;
  }

  if (interpolatedTarget.envFile) {
    options.envFile = interpolatedTarget.envFile;
  }

  return options;
}

function buildTargetConfigurations(
  interpolatedTarget: DockerTargetOptions,
  projectRoot: string,
  imageRef: string,
  isRunTarget = false
): Record<string, any> | undefined {
  if (!interpolatedTarget.configurations) {
    return undefined;
  }

  const configurations: Record<string, any> = {};

  for (const [configName, configOptions] of Object.entries(
    interpolatedTarget.configurations
  )) {
    // Each configuration gets the full treatment with defaults
    // Inherit skipDefaultTag from parent if not explicitly set in config
    configurations[configName] = buildTargetOptions(
      {
        ...configOptions,
        name: interpolatedTarget.name,
        skipDefaultTag:
          configOptions.skipDefaultTag ?? interpolatedTarget.skipDefaultTag,
      },
      projectRoot,
      imageRef,
      isRunTarget
    );
  }

  return configurations;
}

async function createDockerTargets(
  projectRoot: string,
  options: NormalizedDockerPluginOptions,
  context: CreateNodesContext
) {
  const imageRef = getProjectNameFromPath(projectRoot, workspaceRoot);

  const interpolatedBuildTarget = interpolateDockerTargetOptions(
    options.buildTarget,
    projectRoot,
    imageRef,
    context
  );
  const interpolatedRunTarget = interpolateDockerTargetOptions(
    options.runTarget,
    projectRoot,
    imageRef,
    context
  );

  const namedInputs = getNamedInputs(projectRoot, context);
  const targets: Record<string, TargetConfiguration> = {};
  const metadata = {
    targetGroups: {
      ['Docker']: [
        interpolatedBuildTarget.name,
        interpolatedRunTarget.name,
        'nx-release-publish',
      ],
    },
  };

  const buildOptions = buildTargetOptions(
    interpolatedBuildTarget,
    projectRoot,
    imageRef,
    false
  );
  const buildConfigurations = buildTargetConfigurations(
    interpolatedBuildTarget,
    projectRoot,
    imageRef,
    false
  );

  targets[interpolatedBuildTarget.name] = {
    dependsOn: ['build', '^build'],
    command: `docker build .`,
    options: buildOptions,
    ...(buildConfigurations && { configurations: buildConfigurations }),
    inputs: [
      ...('production' in namedInputs
        ? ['production', '^production']
        : ['default', '^default']),
    ],
    metadata: {
      technologies: ['docker'],
      description: `Run Docker build`,
      help: {
        command: `docker build --help`,
        example: {
          options: {
            'cache-from': 'type=s3,region=eu-west-1,bucket=mybucket .',
            'cache-to': 'type=s3,region=eu-west-1,bucket=mybucket .',
          },
        },
      },
    },
  };

  const runOptions = buildTargetOptions(
    interpolatedRunTarget,
    projectRoot,
    imageRef,
    true
  );
  const runConfigurations = buildTargetConfigurations(
    interpolatedRunTarget,
    projectRoot,
    imageRef,
    true
  );

  targets[interpolatedRunTarget.name] = {
    dependsOn: [interpolatedBuildTarget.name],
    command: `docker run {args} ${imageRef}`,
    options: runOptions,
    ...(runConfigurations && { configurations: runConfigurations }),
    inputs: [
      ...('production' in namedInputs
        ? ['production', '^production']
        : ['default', '^default']),
    ],
    metadata: {
      technologies: ['docker'],
      description: `Run Docker run`,
      help: {
        command: `docker run --help`,
        example: {
          options: {
            args: ['-p', '3000:3000'],
          },
        },
      },
    },
  };

  targets['nx-release-publish'] = {
    executor: '@nx/docker:release-publish',
    continuous: false,
  };

  return { targets, metadata };
}

function normalizePluginOptions(
  options: DockerPluginOptions | undefined
): NormalizedDockerPluginOptions {
  const normalizeTarget = (
    target: string | DockerTargetOptions | undefined,
    defaultName: string
  ): DockerTargetOptions => {
    if (typeof target === 'string') {
      return { name: target };
    }
    if (target && typeof target === 'object') {
      return { ...target, name: target.name ?? defaultName };
    }
    return { name: defaultName };
  };

  return {
    buildTarget: normalizeTarget(options?.buildTarget, 'docker:build'),
    runTarget: normalizeTarget(options?.runTarget, 'docker:run'),
  };
}
