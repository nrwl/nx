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
  workspaceDataDirectory,
  PluginCache,
} from '@nx/devkit/internals/plugin-cache';
import { getDaemonClientEnvGeneration } from '@nx/devkit/internals/task-env';
import { applyTestFileDirectives } from '@nx/devkit/internals/test-file-directives';
import { globWithWorkspaceContext } from '@nx/devkit/internals/workspace-context';
import {
  detectPackageManager,
  getPackageManagerCommand,
} from '@nx/devkit/package-manager';
import { joinPathFragments, normalizePath } from '@nx/devkit/path';
import type {
  ProjectConfiguration,
  TargetConfiguration,
} from '@nx/devkit/project-configuration';
import { readdirSync } from 'fs';
import { dirname, join, relative, resolve } from 'path';
import * as posix from 'node:path/posix';
import { NX_PLUGIN_OPTIONS } from '../utils/constants';

export interface CypressPluginOptions {
  ciTargetName?: string;
  targetName?: string;
  openTargetName?: string;
  componentTestingTargetName?: string;
  ciComponentTestingTargetName?: string;
  /**
   * Wait for the web server task's `readyWhen` and test against the URL it
   * reports. Defaults to `true`.
   *
   * @deprecated Leave it unset to wait for the web server task's `readyWhen`,
   * the only behavior in Nx 25. This option will be removed in Nx 25.
   */
  waitForServerReady?: boolean;
  /**
   * Whether to infer a target on the workspace root that installs the Cypress
   * binary, which the targets that run Cypress depend on. Defaults to true. Set
   * it to `false` to not infer the target, or to an object to configure it.
   */
  installBinary?: boolean | InstallBinaryOptions;
}

interface InstallBinaryOptions {
  /** Defaults to `cypress-install`. */
  targetName?: string;
}

interface NormalizedInstallBinaryOptions extends InstallBinaryOptions {
  targetName: string;
}

type NormalizedCypressPluginOptions = Omit<
  CypressPluginOptions,
  'installBinary'
> &
  Required<
    Pick<
      CypressPluginOptions,
      | 'targetName'
      | 'openTargetName'
      | 'componentTestingTargetName'
      | 'ciTargetName'
    >
  > & {
    installBinary: NormalizedInstallBinaryOptions | false;
  };

const cypressConfigGlob = '**/cypress.config.{js,ts,mjs,cjs}';
const defaultPatterns = {
  e2e: {
    specPattern: 'cypress/e2e/**/*.cy.{js,jsx,ts,tsx}',
    excludeSpecPattern: '*.hot-update.js',
  },
  component: {
    specPattern: '**/*.cy.{js,jsx,ts,tsx}',
    excludeSpecPattern: ['/snapshots/*', '/image_snapshots/*'],
  },
};

export const createNodes: CreateNodes<CypressPluginOptions> = [
  cypressConfigGlob,
  async (configFiles, options, context) => {
    const optionsHash = hashObject(options);
    const cachePath = join(
      workspaceDataDirectory,
      `cypress-${optionsHash}.hash`
    );
    const pluginCache = new PluginCache<CypressTargets>(cachePath);
    const packageManager = detectPackageManager(context.workspaceRoot);
    const pmc = getPackageManagerCommand(packageManager);
    const lockFileName = getLockFileName(packageManager);
    const normalizedOptions = normalizeOptions(options);
    // A generated config can read `CI`, which no file hash covers. Other vars
    // stay out of the key, since loading a config can write them.
    const ambientCI = process.env.CI;
    const ambientEnvGeneration = getDaemonClientEnvGeneration();

    try {
      const { entries, preErrors } = await filterCypressConfigs(
        configFiles,
        context
      );

      const projectHashes = await calculateHashesForCreateNodes(
        entries.map((e) => e.projectRoot),
        { ...normalizedOptions, ambientCI },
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
              pluginCache,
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

      if (normalizedOptions.installBinary && results.length > 0) {
        results = [
          ...results,
          [
            results[0][0],
            {
              projects: {
                '.': {
                  targets: buildInstallBinaryTargets(
                    normalizedOptions.installBinary
                  ),
                },
              },
            },
          ],
        ];
      }

      const allErrors = [...preErrors, ...nodeErrors];
      if (allErrors.length > 0) {
        throw new AggregateCreateNodesError(allErrors, results);
      }
      return results;
    } finally {
      // Targets built after the daemon applied another client's env, or after
      // `CI` changed, would be cached under the wrong key.
      if (
        getDaemonClientEnvGeneration() === ambientEnvGeneration &&
        process.env.CI === ambientCI
      ) {
        pluginCache.writeToDisk();
      }
    }
  },
];

export const createNodesV2 = createNodes;

async function createNodesInternal(
  configFilePath: string,
  options: NormalizedCypressPluginOptions,
  context: CreateNodesContext,
  pluginCache: PluginCache<CypressTargets>,
  pmc: ReturnType<typeof getPackageManagerCommand>,
  projectHash: string
) {
  const projectRoot = dirname(configFilePath);
  const hash = projectHash + configFilePath;

  let cypressTargets = pluginCache.get(hash);
  if (!cypressTargets) {
    cypressTargets = await buildCypressTargets(
      configFilePath,
      projectRoot,
      options,
      context,
      pmc
    );
    pluginCache.set(hash, cypressTargets);
  }
  const { targets, metadata } = cypressTargets;

  const project: Omit<ProjectConfiguration, 'root'> = {
    projectType: 'application',
    targets,
    metadata,
  };

  return {
    projects: {
      [projectRoot]: project,
    },
  };
}

function getTargetOutputs(outputs: string[], subfolder?: string): string[] {
  return outputs.map((output) =>
    subfolder ? posix.join(output, subfolder) : output
  );
}

// Normalize a Cypress config folder (e.g. videosFolder, screenshotsFolder) to a
// project-root-relative path, then append the per-spec subfolder. Cypress
// resolves relative folders against the project root (cwd), so this keeps the
// path Cypress writes to in lockstep with what Nx declares as the target's
// outputs — regardless of whether the user wrote a relative path or computed
// an absolute one (e.g. via `path.resolve` / `__dirname`).
function serializeConfigPath(
  configPath: string,
  projectRoot: string,
  workspaceRoot: string,
  outputSubfolder: string
): string {
  if (!configPath) {
    return configPath;
  }

  const fullProjectRoot = resolve(workspaceRoot, projectRoot);
  const fullConfigPath = resolve(fullProjectRoot, configPath);
  const relativeConfigPath = normalizePath(
    relative(fullProjectRoot, fullConfigPath)
  );

  return normalizePath(join(relativeConfigPath, outputSubfolder));
}

function getTargetConfig(
  cypressConfig: any,
  projectRoot: string,
  workspaceRoot: string,
  outputSubfolder: string,
  ciBaseUrl?: string
): string {
  const config: {
    baseUrl?: string;
    videosFolder?: string;
    screenshotsFolder?: string;
    e2e?: { videosFolder?: string; screenshotsFolder?: string };
    component?: { videosFolder?: string; screenshotsFolder?: string };
  } = {};
  if (ciBaseUrl) {
    config.baseUrl = ciBaseUrl;
  }

  const { screenshotsFolder, videosFolder, e2e, component } = cypressConfig;

  if (videosFolder) {
    config.videosFolder = serializeConfigPath(
      videosFolder,
      projectRoot,
      workspaceRoot,
      outputSubfolder
    );
  }

  if (screenshotsFolder) {
    config.screenshotsFolder = serializeConfigPath(
      screenshotsFolder,
      projectRoot,
      workspaceRoot,
      outputSubfolder
    );
  }

  if (e2e) {
    const e2eConfig: { videosFolder?: string; screenshotsFolder?: string } = {};
    config.e2e = e2eConfig;
    if (e2e.videosFolder) {
      e2eConfig.videosFolder = serializeConfigPath(
        e2e.videosFolder,
        projectRoot,
        workspaceRoot,
        outputSubfolder
      );
    }
    if (e2e.screenshotsFolder) {
      e2eConfig.screenshotsFolder = serializeConfigPath(
        e2e.screenshotsFolder,
        projectRoot,
        workspaceRoot,
        outputSubfolder
      );
    }
  }

  if (component) {
    const componentConfig: {
      videosFolder?: string;
      screenshotsFolder?: string;
    } = {};
    config.component = componentConfig;
    if (component.videosFolder) {
      componentConfig.videosFolder = serializeConfigPath(
        component.videosFolder,
        projectRoot,
        workspaceRoot,
        outputSubfolder
      );
    }
    if (component.screenshotsFolder) {
      componentConfig.screenshotsFolder = serializeConfigPath(
        component.screenshotsFolder,
        projectRoot,
        workspaceRoot,
        outputSubfolder
      );
    }
  }

  // Stringify twice to escape the quotes.
  return JSON.stringify(JSON.stringify(config));
}

function getOutputs(
  projectRoot: string,
  cypressConfig: any,
  testingType: 'e2e' | 'component',
  workspaceRoot: string
): string[] {
  const fullProjectRoot = resolve(workspaceRoot, projectRoot);
  function getOutput(outputPath: string): string {
    const fullPath = resolve(fullProjectRoot, outputPath);
    const relativeToProjectRoot = normalizePath(
      relative(fullProjectRoot, fullPath)
    );
    if (relativeToProjectRoot.startsWith('..')) {
      return joinPathFragments(
        '{workspaceRoot}',
        relative(workspaceRoot, fullPath)
      );
    }
    return joinPathFragments('{projectRoot}', relativeToProjectRoot);
  }

  const { screenshotsFolder, videosFolder, e2e, component } = cypressConfig;
  const outputs = [];

  if (videosFolder) {
    outputs.push(getOutput(videosFolder));
  }

  if (screenshotsFolder) {
    outputs.push(getOutput(screenshotsFolder));
  }

  switch (testingType) {
    case 'e2e': {
      if (e2e.videosFolder) {
        outputs.push(getOutput(e2e.videosFolder));
      }
      if (e2e.screenshotsFolder) {
        outputs.push(getOutput(e2e.screenshotsFolder));
      }
      break;
    }
    case 'component': {
      if (component.videosFolder) {
        outputs.push(getOutput(component.videosFolder));
      }
      if (component.screenshotsFolder) {
        outputs.push(getOutput(component.screenshotsFolder));
      }
      break;
    }
  }

  return outputs;
}

type CypressTargets = Pick<ProjectConfiguration, 'targets' | 'metadata'>;

async function buildCypressTargets(
  configFilePath: string,
  projectRoot: string,
  options: NormalizedCypressPluginOptions,
  context: CreateNodesContext,
  pmc: ReturnType<typeof getPackageManagerCommand>
): Promise<CypressTargets> {
  const cypressConfig = await loadConfigFile(
    join(context.workspaceRoot, configFilePath)
  );

  const pluginPresetOptions = {
    ...cypressConfig.e2e?.[NX_PLUGIN_OPTIONS],
    ...cypressConfig.env,
    ...cypressConfig.e2e?.env,
  };

  const commands: Record<string, string> =
    pluginPresetOptions?.webServerCommands;
  // A copy, since `default` is deleted below and configs can share the object.
  const webServerCommands: Record<string, string> = commands && {
    ...commands,
    // The spread skips an inherited `default`, which the targets use.
    ...(commands.default ? { default: commands.default } : {}),
  };
  const shouldReuseExistingServer =
    pluginPresetOptions?.reuseExistingServer ?? true;
  const waitForServer: { waitFor?: 'ready' } =
    options.waitForServerReady === false ? {} : { waitFor: 'ready' };

  const namedInputs = getNamedInputs(projectRoot, context);

  const targets: Record<string, TargetConfiguration> = {};
  let metadata: ProjectConfiguration['metadata'];
  const tsNodeCompilerOptions = JSON.stringify({ customConditions: null });

  if ('e2e' in cypressConfig) {
    targets[options.targetName] = {
      command: `cypress run`,
      options: {
        cwd: projectRoot,
        env: { TS_NODE_COMPILER_OPTIONS: tsNodeCompilerOptions },
      },
      cache: true,
      inputs: [...getInputs(namedInputs), { env: 'CI' }],
      outputs: getOutputs(
        projectRoot,
        cypressConfig,
        'e2e',
        context.workspaceRoot
      ),
      metadata: {
        technologies: ['cypress'],
        description: 'Runs Cypress Tests',
        help: {
          command: `${pmc.exec} cypress run --help`,
          example: {
            args: ['--dev', '--headed'],
          },
        },
      },
    };

    if (webServerCommands?.default) {
      const webServerCommandTask = shouldReuseExistingServer
        ? parseTaskFromCommand(webServerCommands.default)
        : null;
      if (webServerCommandTask) {
        targets[options.targetName].dependsOn = [
          {
            projects: [webServerCommandTask.project],
            target: webServerCommandTask.target,
            ...waitForServer,
          },
        ];
      } else {
        targets[options.targetName].parallelism = false;
      }

      delete webServerCommands.default;
    } else {
      targets[options.targetName].parallelism = false;
    }
    dependOnInstallTarget(targets[options.targetName], options.installBinary);

    if (Object.keys(webServerCommands ?? {}).length > 0) {
      const configurations = (targets[options.targetName].configurations ??=
        {});
      for (const [configuration, webServerCommand] of Object.entries(
        webServerCommands ?? {}
      )) {
        configurations[configuration] = {
          command: `cypress run --env webServerCommand="${webServerCommand}"`,
        };
      }
    }

    const ciWebServerCommand: string = pluginPresetOptions?.ciWebServerCommand;
    if (ciWebServerCommand) {
      const { specFiles, specPatterns, excludeSpecPatterns } =
        await getSpecFilesAndPatternsForTestType(
          cypressConfig,
          'e2e',
          context.workspaceRoot,
          projectRoot
        );

      const ciBaseUrl = pluginPresetOptions?.ciBaseUrl;

      const dependsOn: TargetConfiguration['dependsOn'] = [];
      const outputs = getOutputs(
        projectRoot,
        cypressConfig,
        'e2e',
        context.workspaceRoot
      );
      const inputs = getInputs(namedInputs);

      const groupName = 'E2E (CI)';
      const ciTargetGroup: string[] = [];
      metadata = { targetGroups: { [groupName]: ciTargetGroup } };
      const ciWebServerCommandTask = shouldReuseExistingServer
        ? parseTaskFromCommand(ciWebServerCommand)
        : null;

      for (const file of specFiles) {
        const relativeSpecFilePath = normalizePath(relative(projectRoot, file));

        if (relativeSpecFilePath.includes('../')) {
          throw new Error(
            '@nx/cypress/plugin attempted to run tests outside of the project root. This is not supported and should not happen. Please open an issue at https://github.com/nrwl/nx/issues/new/choose with the following information:\n\n' +
              `\n\n${JSON.stringify(
                {
                  projectRoot,
                  relativeSpecFilePath,
                  specFiles,
                  context,
                  excludeSpecPatterns,
                  specPatterns,
                },
                null,
                2
              )}`
          );
        }

        const targetName = options.ciTargetName + '--' + relativeSpecFilePath;
        const outputSubfolder = relativeSpecFilePath
          .replace(/[\/\\]/g, '-')
          .replace(/\./g, '-');

        ciTargetGroup.push(targetName);
        targets[targetName] = {
          outputs: getTargetOutputs(outputs, outputSubfolder),
          inputs,
          cache: true,
          command: `cypress run --env webServerCommand="${ciWebServerCommand}" --spec ${relativeSpecFilePath} --config=${getTargetConfig(
            cypressConfig,
            projectRoot,
            context.workspaceRoot,
            outputSubfolder,
            ciBaseUrl
          )}`,
          options: {
            cwd: projectRoot,
            env: { TS_NODE_COMPILER_OPTIONS: tsNodeCompilerOptions },
          },
          metadata: {
            technologies: ['cypress'],
            description: `Runs Cypress Tests in ${relativeSpecFilePath} in CI`,
            help: {
              command: `${pmc.exec} cypress run --help`,
              example: {
                args: ['--dev', '--headed'],
              },
            },
          },
        };
        dependsOn.push({
          target: targetName,
          params: 'forward',
          options: 'forward',
        });

        if (ciWebServerCommandTask) {
          targets[targetName].dependsOn = [
            {
              target: ciWebServerCommandTask.target,
              projects: [ciWebServerCommandTask.project],
              ...waitForServer,
            },
          ];
        } else {
          targets[targetName].parallelism = false;
        }

        targets[targetName] = applyTestFileDirectives(
          targets[targetName],
          context.workspaceRoot,
          file,
          { ignoreServerInputs: true }
        );
        // After the directives, which mark dependencies naming projects as servers
        dependOnInstallTarget(targets[targetName], options.installBinary);
      }

      targets[options.ciTargetName] = {
        executor: 'nx:noop',
        cache: true,
        inputs,
        outputs,
        dependsOn,
        metadata: {
          technologies: ['cypress'],
          description: 'Runs Cypress Tests in CI',
          nonAtomizedTarget: options.targetName,
          help: {
            command: `${pmc.exec} cypress run --help`,
            example: {
              args: ['--dev', '--headed'],
            },
          },
        },
      };

      if (!ciWebServerCommandTask) {
        targets[options.ciTargetName].parallelism = false;
      }

      ciTargetGroup.push(options.ciTargetName);
    }
  }

  if ('component' in cypressConfig) {
    const inputs = getInputs(namedInputs);
    const outputs = getOutputs(
      projectRoot,
      cypressConfig,
      'component',
      context.workspaceRoot
    );

    // This will not override the e2e target if it is the same
    if (!targets[options.componentTestingTargetName]) {
      targets[options.componentTestingTargetName] = {
        command: `cypress run --component`,
        options: {
          cwd: projectRoot,
          env: { TS_NODE_COMPILER_OPTIONS: tsNodeCompilerOptions },
        },
        cache: true,
        inputs,
        outputs,
        metadata: {
          technologies: ['cypress'],
          description: 'Runs Cypress Component Tests',
          help: {
            command: `${pmc.exec} cypress run --help`,
            example: {
              args: ['--dev', '--headed'],
            },
          },
        },
      };
      dependOnInstallTarget(
        targets[options.componentTestingTargetName],
        options.installBinary
      );
    }

    if (options.ciComponentTestingTargetName) {
      const { specFiles, specPatterns, excludeSpecPatterns } =
        await getSpecFilesAndPatternsForTestType(
          cypressConfig,
          'component',
          context.workspaceRoot,
          projectRoot
        );

      const dependsOn: TargetConfiguration['dependsOn'] = [];
      const groupName = 'Component Testing (CI)';
      metadata ??= {};
      metadata.targetGroups ??= {};
      const ctCiTargetGroup = (metadata.targetGroups[groupName] ??= []);

      for (const file of specFiles) {
        const relativeSpecFilePath = normalizePath(relative(projectRoot, file));

        if (relativeSpecFilePath.includes('../')) {
          throw new Error(
            '@nx/cypress/plugin attempted to run tests outside of the project root. This is not supported and should not happen. Please open an issue at https://github.com/nrwl/nx/issues/new/choose with the following information:\n\n' +
              `\n\n${JSON.stringify(
                {
                  projectRoot,
                  relativeSpecFilePath,
                  specFiles,
                  context,
                  excludeSpecPatterns,
                  specPatterns,
                },
                null,
                2
              )}`
          );
        }

        const targetName =
          options.ciComponentTestingTargetName + '--' + relativeSpecFilePath;
        const outputSubfolder = relativeSpecFilePath
          .replace(/[\/\\]/g, '-')
          .replace(/\./g, '-');

        ctCiTargetGroup.push(targetName);
        targets[targetName] = {
          outputs: getTargetOutputs(outputs, outputSubfolder),
          inputs,
          cache: true,
          command: `cypress run --component --spec ${relativeSpecFilePath} --config=${getTargetConfig(
            cypressConfig,
            projectRoot,
            context.workspaceRoot,
            outputSubfolder
          )}`,
          options: {
            cwd: projectRoot,
            env: { TS_NODE_COMPILER_OPTIONS: tsNodeCompilerOptions },
          },
          // Cypress handles starting the server, there's no separate server
          // target we can use as continuous, so we need to disable parallelism
          // to avoid port conflicts
          parallelism: false,
          metadata: {
            technologies: ['cypress'],
            description: `Runs Cypress Component Tests for ${relativeSpecFilePath} in CI`,
            help: {
              command: `${pmc.exec} cypress run --help`,
              example: {
                args: ['--dev', '--headed'],
              },
            },
          },
        };
        dependOnInstallTarget(targets[targetName], options.installBinary);
        dependsOn.push({
          target: targetName,
          params: 'forward',
          options: 'forward',
        });
      }

      targets[options.ciComponentTestingTargetName] = {
        executor: 'nx:noop',
        cache: true,
        inputs,
        outputs,
        dependsOn,
        metadata: {
          technologies: ['cypress'],
          description: 'Runs Cypress Component Tests in CI',
          nonAtomizedTarget: options.componentTestingTargetName,
          help: {
            command: `${pmc.exec} cypress run --help`,
            example: {
              args: ['--dev', '--headed'],
            },
          },
        },
      };

      ctCiTargetGroup.push(options.ciComponentTestingTargetName);
    }
  }

  targets[options.openTargetName] = {
    command: `cypress open`,
    options: {
      cwd: projectRoot,
      env: { TS_NODE_COMPILER_OPTIONS: tsNodeCompilerOptions },
    },
    metadata: {
      technologies: ['cypress'],
      description: 'Opens Cypress',
      help: {
        command: `${pmc.exec} cypress open --help`,
        example: {
          args: ['--dev', '--e2e'],
        },
      },
    },
  };
  dependOnInstallTarget(targets[options.openTargetName], options.installBinary);

  return { targets, metadata };
}

function normalizeOptions(
  options: CypressPluginOptions | undefined
): NormalizedCypressPluginOptions {
  options ??= {};
  options.targetName ??= 'e2e';
  options.openTargetName ??= 'open-cypress';
  options.componentTestingTargetName ??= 'component-test';
  options.ciTargetName ??= 'e2e-ci';
  // must be explicitly provided to opt-in to atomized component testing
  options.ciComponentTestingTargetName;
  return {
    ...options,
    targetName: options.targetName,
    openTargetName: options.openTargetName,
    componentTestingTargetName: options.componentTestingTargetName,
    ciTargetName: options.ciTargetName,
    installBinary: normalizeInstallBinaryOptions(options.installBinary),
  };
}

function normalizeInstallBinaryOptions(
  option: CypressPluginOptions['installBinary']
): NormalizedInstallBinaryOptions | false {
  if (option === false) {
    return false;
  }
  const configured =
    typeof option === 'object' && option !== null ? option : {};
  return {
    ...configured,
    targetName: configured.targetName ?? 'cypress-install',
  };
}

function buildInstallBinaryTargets({
  targetName,
}: NormalizedInstallBinaryOptions): Record<string, TargetConfiguration> {
  return {
    [targetName]: {
      executor: '@nx/cypress:install-binary',
      cache: false,
      options: {},
      metadata: {
        technologies: ['cypress'],
        description: 'Installs the Cypress binary the Cypress tests use.',
      },
    },
  };
}

function dependOnInstallTarget(
  targetConfig: TargetConfiguration,
  installBinary: NormalizedCypressPluginOptions['installBinary']
): void {
  if (installBinary) {
    targetConfig.dependsOn = [
      ...(targetConfig.dependsOn ?? []),
      // Nx names the root project later, so only its directory is known here
      { projects: ['directory:.'], target: installBinary.targetName },
    ];
  }
}

function getInputs(
  namedInputs: ReturnType<typeof getNamedInputs>
): NonNullable<TargetConfiguration['inputs']> {
  return [
    ...('production' in namedInputs
      ? ['default', '^production']
      : ['default', '^default']),

    {
      externalDependencies: ['cypress'],
    },
  ];
}

function parseTaskFromCommand(command: string): {
  project: string;
  target: string;
} | null {
  const nxRunRegex =
    /^(?:(?:npx|yarn|bun|pnpm|pnpm exec|pnpx) )?nx run (\S+:\S+)$/;
  const infixRegex = /^(?:(?:npx|yarn|bun|pnpm|pnpm exec|pnpx) )?nx (\S+ \S+)$/;

  const nxRunMatch = command.match(nxRunRegex);
  if (nxRunMatch) {
    const [project, target] = nxRunMatch[1].split(':');
    return { project, target };
  }

  const infixMatch = command.match(infixRegex);
  if (infixMatch) {
    const [target, project] = infixMatch[1].split(' ');
    return { project, target };
  }

  return null;
}

async function getSpecFilesAndPatternsForTestType(
  cypressConfig: any,
  testType: 'e2e' | 'component',
  workspaceRoot: string,
  projectRoot: string
): Promise<{
  specFiles: string[];
  specPatterns: string[];
  excludeSpecPatterns: string[];
}> {
  const specPattern =
    cypressConfig[testType].specPattern ??
    defaultPatterns[testType].specPattern;
  const specPatterns = Array.isArray(specPattern)
    ? specPattern.map((p) => posix.join(projectRoot, p))
    : [posix.join(projectRoot, specPattern)];

  const excludeSpecPattern =
    cypressConfig[testType].excludeSpecPattern ??
    defaultPatterns[testType].excludeSpecPattern;
  const excludeSpecPatterns: string[] = Array.isArray(excludeSpecPattern)
    ? excludeSpecPattern.map((p) => posix.join(projectRoot, p))
    : [posix.join(projectRoot, excludeSpecPattern)];
  const specFiles = await globWithWorkspaceContext(
    workspaceRoot,
    specPatterns,
    excludeSpecPatterns
  );

  return { specFiles, specPatterns, excludeSpecPatterns };
}

interface CypressEntry {
  configFile: string;
  projectRoot: string;
}

async function filterCypressConfigs(
  configFiles: readonly string[],
  context: CreateNodesContext
): Promise<{
  entries: CypressEntry[];
  preErrors: Array<[string, Error]>;
}> {
  const preErrors: Array<[string, Error]> = [];
  const candidates = await Promise.all(
    configFiles.map(async (configFile): Promise<CypressEntry | null> => {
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
    entries: candidates.filter((c): c is CypressEntry => c !== null),
    preErrors,
  };
}
