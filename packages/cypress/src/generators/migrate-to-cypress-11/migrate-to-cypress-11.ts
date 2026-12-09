import { forEachExecutorOptions } from '@nx/devkit/internals/generators';
import {
  formatFiles,
  installPackagesTask,
  readProjectConfiguration,
  Tree,
  updateJson,
  updateProjectConfiguration,
} from '@nx/devkit/generators';
import { joinPathFragments, logger, stripIndents } from '@nx/devkit/utils';
import { ProjectConfiguration } from '@nx/devkit/workspace';
import { CypressExecutorOptions } from '../../executors/cypress/schema';
import {
  assertMinimumCypressVersion,
  getInstalledCypressMajorVersion,
} from '../../utils/versions';
import {
  addConfigToTsConfig,
  createNewCypressConfig,
  findCypressConfigs,
  updatePluginFile,
  updateProjectPaths,
  writeNewConfig,
} from './conversion.util';

function migrateCypressExecutorOptions(
  tree: Tree,
  projectName: string,
  target: string,
  configuration: string | undefined,
  previousCypressConfigs: Map<
    string,
    ReturnType<
      (
        tree: Tree,
        projectConfig: ProjectConfiguration,
        cypressConfigPathJson: string
      ) => {
        cypressConfigTs: Record<string, any>;
        cypressConfigJson: Record<string, any>;
      }
    >
  >
) {
  try {
    const projectConfig = readProjectConfiguration(tree, projectName);

    const { cypressConfigPathJson, cypressConfigPathTs } = findCypressConfigs(
      tree,
      projectConfig,
      target,
      configuration
    );

    if (!cypressConfigPathJson || !cypressConfigPathTs) {
      return;
    }
    // a matching cypress ts file hasn't been made yet. need to migrate.
    if (
      tree.exists(cypressConfigPathJson) &&
      !tree.exists(cypressConfigPathTs)
    ) {
      let cypressConfigs = createNewCypressConfig(
        tree,
        projectConfig,
        cypressConfigPathJson
      );
      cypressConfigs = updatePluginFile(tree, projectConfig, cypressConfigs);
      writeNewConfig(tree, cypressConfigPathTs, cypressConfigs);

      previousCypressConfigs.set(cypressConfigPathJson, cypressConfigs);
      tree.delete(cypressConfigPathJson);
    }
    // ts file has been made and matching json file has been removed only need to update the project config
    if (
      !tree.exists(cypressConfigPathJson) &&
      tree.exists(cypressConfigPathTs)
    ) {
      const cypressConfigs = previousCypressConfigs.get(cypressConfigPathJson);
      if (!cypressConfigs) {
        throw new Error(
          `Cannot find the migrated config for ${cypressConfigPathJson}.`
        );
      }

      updateProjectPaths(tree, projectConfig, cypressConfigs);
      addConfigToTsConfig(
        tree,
        (configuration
          ? projectConfig.targets?.[target]?.configurations?.[configuration]
              ?.tsConfig
          : projectConfig.targets?.[target]?.options?.tsConfig) ||
          joinPathFragments(projectConfig.root, 'tsconfig.json'),
        cypressConfigPathTs
      );

      const targetConfig = projectConfig.targets?.[target];
      if (!targetConfig) {
        throw new Error(`Cannot find the ${target} target.`);
      }
      if (configuration) {
        if (!targetConfig.configurations) {
          throw new Error(
            `Cannot find configurations for the ${target} target.`
          );
        }
        targetConfig.configurations[configuration] = {
          ...targetConfig.configurations[configuration],
          cypressConfig: cypressConfigPathTs,
        };
      } else {
        targetConfig.options = {
          ...targetConfig.options,
          cypressConfig: cypressConfigPathTs,
        };
      }

      if (!targetConfig.options) {
        throw new Error(`Cannot find options for the ${target} target.`);
      }
      targetConfig.options.testingType = 'e2e';

      updateProjectConfiguration(tree, projectName, projectConfig);
    }
  } catch (e) {
    logger.error(stripIndents`
NX There was an error converting ${projectName}:${target}.
You can manually update the project by following the migration guide if need be.
https://nx.dev/docs/kb/cypress-v11-migration
  `);
    throw e;
  }
}

export async function migrateCypressProject(tree: Tree) {
  assertMinimumCypressVersion(8);
  const installedCypressMajorVersion = getInstalledCypressMajorVersion(tree);
  if (
    installedCypressMajorVersion !== null &&
    installedCypressMajorVersion >= 10
  ) {
    logger.info('NX This workspace is already using Cypress v10+');
    return;
  }
  // keep history of cypress configs as some workspaces share configs
  // if we don't have the already migrated configs
  // it prevents us from being able to rename files for those projects
  const previousCypressConfigs = new Map<
    string,
    ReturnType<typeof createNewCypressConfig>
  >();

  forEachExecutorOptions<CypressExecutorOptions>(
    tree,
    '@nx/cypress:cypress',
    (currentValue, projectName, target, configuration) => {
      migrateCypressExecutorOptions(
        tree,
        projectName,
        target,
        configuration,
        previousCypressConfigs
      );
    }
  );

  forEachExecutorOptions<CypressExecutorOptions>(
    tree,
    '@nrwl/cypress:cypress',
    (currentValue, projectName, target, configuration) => {
      migrateCypressExecutorOptions(
        tree,
        projectName,
        target,
        configuration,
        previousCypressConfigs
      );
    }
  );

  updateJson(tree, 'package.json', (json) => {
    json.devDependencies['cypress'] = '^11.2.0';
    return json;
  });

  await formatFiles(tree);

  if (tree.exists('cypress.json')) {
    logger.warn(stripIndents`A root cypress.json file was found. 
    You should remove this file as it will cause an error when running Cypress.
    If you want to share options between Cypress projects. 
    You can create a root ts file and import it into each project's cypress config file.
    More Info: https://github.com/nrwl/nx/issues/11512#issuecomment-1213420638
    `);
  }
  return () => {
    installPackagesTask(tree);
  };
}

export default migrateCypressProject;
