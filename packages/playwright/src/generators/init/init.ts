import { addPlugin } from '@nx/devkit/internals/generators';
import {
  addDependenciesToPackageJson,
  formatFiles,
  GeneratorCallback,
  runTasksInSerial,
  Tree,
} from '@nx/devkit/generators';
import { createProjectGraphAsync } from '@nx/devkit/project-graph';
import { createNodesV2 } from '../../plugins/plugin';
import { assertSupportedPlaywrightVersion } from '../../utils/assert-supported-playwright-version';
import { nxVersion, playwrightVersion } from '../../utils/versions';
import { InitGeneratorSchema } from './schema';

export function initGenerator(tree: Tree, options: InitGeneratorSchema) {
  return initGeneratorInternal(tree, options);
}

export async function initGeneratorInternal(
  tree: Tree,
  options: InitGeneratorSchema
) {
  assertSupportedPlaywrightVersion(tree);

  const tasks: GeneratorCallback[] = [];

  if (!options.skipPackageJson) {
    tasks.push(
      addDependenciesToPackageJson(
        tree,
        {},
        {
          '@nx/playwright': nxVersion,
          '@playwright/test': playwrightVersion,
        },
        undefined,
        options.keepExistingVersions ?? true
      )
    );
  }

  await addPlugin(
    tree,
    await createProjectGraphAsync(),
    '@nx/playwright/plugin',
    createNodesV2,
    {
      targetName: ['e2e', 'playwright:e2e', 'playwright-e2e'],
      installBrowsers: [
        undefined,
        { targetName: 'playwright:install' },
        { targetName: 'playwright-install-browsers' },
      ],
    },
    options.updatePackageScripts ?? false
  );

  if (!options.skipFormat) {
    await formatFiles(tree);
  }

  return runTasksInSerial(...tasks);
}

export default initGenerator;
