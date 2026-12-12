import {
  migrateProjectExecutorsToPlugin,
  NoTargetsToMigrateError,
  processTargetOutputs,
  toProjectRelativePath,
  type InferredTargetConfiguration,
} from '@nx/devkit/internals/generators';
import { createProjectGraphAsync } from '@nx/devkit/project-graph';
import { formatFiles, type Tree } from '@nx/devkit/generators';
import { logger } from '@nx/devkit/utils';
import { type TargetConfiguration } from '@nx/devkit/workspace';
import { createNodesV2, type CypressPluginOptions } from '../../plugins/plugin';
import { assertSupportedCypressVersion } from '../../utils/assert-supported-cypress-version';
import { addBuildTargetToComponentTestingPreset } from './lib/add-build-target-to-ct-preset';
import { addDevServerTargetToConfig } from './lib/add-dev-server-target-to-config';
import { addExcludeSpecPattern } from './lib/add-exclude-spec-pattern';
import {
  executorOptions,
  targetOptionsToCliMap,
} from './lib/target-options-map';
import { upsertBaseUrl } from './lib/upsert-baseUrl';

interface Schema {
  project?: string;
  all?: boolean;
  skipFormat?: boolean;
}

export async function convertToInferred(tree: Tree, options: Schema) {
  assertSupportedCypressVersion(tree);

  const projectGraph = await createProjectGraphAsync();
  const migratedProjects =
    await migrateProjectExecutorsToPlugin<CypressPluginOptions>(
      tree,
      projectGraph,
      '@nx/cypress/plugin',
      createNodesV2,
      {
        targetName: 'cypress',
        ciTargetName: 'e2e-ci',
        componentTestingTargetName: 'component-test',
        openTargetName: 'open-cypress',
      },
      [
        {
          executors: ['@nx/cypress:cypress', '@nrwl/cypress:cypress'],
          postTargetTransformer,
          targetPluginOptionMapper: (targetName) => ({ targetName }),
        },
      ],
      options.project
    );

  if (migratedProjects.size === 0) {
    throw new NoTargetsToMigrateError();
  }

  if (!options.skipFormat) {
    await formatFiles(tree);
  }
}

function postTargetTransformer(
  target: TargetConfiguration,
  tree: Tree,
  projectDetails: { projectName: string; root: string },
  inferredTargetConfiguration: InferredTargetConfiguration
): TargetConfiguration {
  removeUnknownExecutorOptions(
    target,
    projectDetails.projectName,
    inferredTargetConfiguration.name
  );

  if (target.options?.testingType === 'component') {
    moveBuildTargetToComponentTestingPreset(
      tree,
      target,
      projectDetails.projectName
    );
  }

  if (target.options) {
    handlePropertiesInOptions(
      tree,
      target.options,
      projectDetails.root,
      target
    );

    if (Object.keys(target.options).length === 0) {
      delete target.options;
    }
  }

  if (target.configurations) {
    for (const configurationName in target.configurations) {
      const configuration = target.configurations[configurationName];
      handlePropertiesInOptions(
        tree,
        configuration,
        projectDetails.root,
        target
      );
    }

    if (Object.keys(target.configurations).length !== 0) {
      for (const configuration in target.configurations) {
        if (Object.keys(target.configurations[configuration]).length === 0) {
          delete target.configurations[configuration];
        }
      }
      if (Object.keys(target.configurations).length === 0) {
        delete target.configurations;
      }
    }
  }

  if (target.outputs) {
    processTargetOutputs(target, [], inferredTargetConfiguration, {
      projectName: projectDetails.projectName,
      projectRoot: projectDetails.root,
    });
  }

  return target;
}

/**
 * Drops options the executor never defined and therefore ignored. The converted
 * target forwards its options to run-commands, which reads some of them as its
 * own, and `command` replaces the Cypress command outright.
 */
function removeUnknownExecutorOptions(
  target: TargetConfiguration,
  projectName: string,
  targetName: string
): void {
  const dropped = new Set<string>();
  const strip = (options: Record<string, any> | undefined) => {
    if (!options) return;
    for (const option of Object.keys(options)) {
      if (!executorOptions.has(option)) {
        delete options[option];
        dropped.add(option);
      }
    }
  };

  strip(target.options);
  for (const configuration of Object.values(target.configurations ?? {})) {
    strip(configuration);
  }

  if (dropped.size) {
    const names = [...dropped].map((option) => `"${option}"`).join(', ');
    const [subject, object] =
      dropped.size === 1 ? ['that option', 'it'] : ['those options', 'them'];
    logger.warn(
      `Removed ${names} from the "${targetName}" target of project "${projectName}". The "@nx/cypress:cypress" executor did not define ${subject}, so keeping ${object} would change what the converted target runs.`
    );
  }
}

function moveBuildTargetToComponentTestingPreset(
  tree: Tree,
  target: TargetConfiguration,
  projectName: string
) {
  const defaultConfiguration = target.defaultConfiguration
    ? target.configurations?.[target.defaultConfiguration]
    : undefined;
  const buildTarget: string | undefined =
    defaultConfiguration?.devServerTarget ?? target.options.devServerTarget;
  const { cypressConfig } = target.options;
  if (
    buildTarget &&
    !(
      cypressConfig &&
      addBuildTargetToComponentTestingPreset(tree, cypressConfig, buildTarget)
    )
  ) {
    logger.warn(
      `Could not set the component testing build target of project "${projectName}" in its Cypress config. Pass it to nxComponentTestingPreset as buildTarget: "${buildTarget}".`
    );
  }

  const removeDevServerTarget = (
    options: Record<string, any> | undefined,
    location: string
  ) => {
    if (options?.devServerTarget && options.devServerTarget !== buildTarget) {
      logger.warn(
        `Removed devServerTarget "${options.devServerTarget}" from the ${location} of project "${projectName}". Component testing uses the single buildTarget passed to nxComponentTestingPreset.`
      );
    }
    delete options?.devServerTarget;
  };
  removeDevServerTarget(target.options, 'options');
  for (const [name, configuration] of Object.entries(
    target.configurations ?? {}
  )) {
    removeDevServerTarget(configuration, `"${name}" configuration`);
  }
}

function handlePropertiesInOptions(
  tree: Tree,
  options: Record<string, any>,
  projectRoot: string,
  target: TargetConfiguration
) {
  let configFilePath: string | undefined;
  if ('cypressConfig' in options) {
    const cypressConfig: string = options.cypressConfig;
    configFilePath = cypressConfig;
    options['config-file'] = toProjectRelativePath(cypressConfig, projectRoot);
    delete options.cypressConfig;
  }

  if ('skipServe' in options) {
    delete options.skipServe;
  }

  for (const [key, cliKey] of Object.entries(targetOptionsToCliMap)) {
    if (options[key]) {
      const prevValue = options[key];
      delete options[key];
      options[cliKey] = prevValue;
    }
  }

  if ('exit' in options && !options.exit) {
    delete options.exit;
    options['no-exit'] = true;
  }

  if ('testingType' in options) {
    delete options.testingType;
  }

  if ('watch' in options) {
    options.headed = true;
    options['no-exit'] = true;
    delete options.watch;
  }

  if (options.baseUrl && configFilePath) {
    upsertBaseUrl(tree, configFilePath, options.baseUrl);
    delete options.baseUrl;
  }

  if (options.devServerTarget && configFilePath) {
    const webServerCommands: Record<string, string> = {
      default: `npx nx run ${options.devServerTarget}`,
    };
    delete options.devServerTarget;

    if (target.configurations && configFilePath) {
      for (const configuration in target.configurations) {
        if (target.configurations[configuration]?.devServerTarget) {
          webServerCommands[configuration] =
            `npx nx run ${target.configurations[configuration].devServerTarget}`;
          delete target.configurations[configuration].devServerTarget;
        }
      }
    }

    addDevServerTargetToConfig(
      tree,
      configFilePath,
      webServerCommands,
      webServerCommands?.['ci']
    );
  }

  if ('ignoreTestFiles' in options) {
    if (!configFilePath) {
      throw new Error(
        'The "ignoreTestFiles" option requires the "cypressConfig" option.'
      );
    }
    addExcludeSpecPattern(tree, configFilePath, options.ignoreTestFiles);
    delete options.ignoreTestFiles;
  }
}

export default convertToInferred;
