import { formatFiles, readJson, Tree } from '@nx/devkit/generators';
import { output } from '@nx/devkit/utils';
import { assertSupportedPackageVersion } from '@nx/devkit/internals/utils';

import { callAutomigrate, callUpgrade } from './calling-storybook-cli';
import {
  checkStorybookInstalled,
  getAllStorybookInfo,
  handleMigrationResult,
  logResult,
  onlyShowGuide,
} from './helper-functions';
import { Schema } from './schema';
import { isDryRun } from '../../utils/utilities';

// Below the plugin's floor, because this generator moves Storybook 8 onto it.
const minStorybookVersion = '8.0.0';

export async function migrate9Generator(tree: Tree, schema: Schema) {
  assertSupportedPackageVersion(tree, 'storybook', minStorybookVersion);

  schema.versionTag = schema.versionTag ?? 'latest';
  const packageJson = readJson(tree, 'package.json');
  if (!checkStorybookInstalled(packageJson)) {
    output.error({
      title: 'No Storybook packages installed',
      bodyLines: [
        `🚨 Nx did not find any Storybook packages installed in your workspace.`,
        `So no migration is necessary.`,
      ],
    });
    return;
  }

  const allStorybookProjects: {
    [key: string]: {
      configDir: string;
    };
  } = getAllStorybookInfo(tree);

  if (schema.onlyShowListOfCommands || isDryRun()) {
    onlyShowGuide(allStorybookProjects);
    return;
  }
  if (!schema.noUpgrade) {
    callUpgrade(schema);
  }

  if (Object.entries(allStorybookProjects).length) {
    let migrateResult: {
      successfulProjects: {};
      failedProjects: {};
    };
    migrateResult = callAutomigrate(allStorybookProjects, schema);

    migrateResult = handleMigrationResult(migrateResult, allStorybookProjects);
    logResult(tree, migrateResult);
  }

  await formatFiles(tree);
}

export default migrate9Generator;
