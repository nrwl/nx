import { logger } from '@nx/devkit/utils';
import { type Tree } from '@nx/devkit/generators';
import { migrateRemovedExecutors } from '@nx/devkit/internals/generators';
import { convertConfigToWebpackPluginGenerator } from '../../generators/convert-config-to-webpack-plugin/convert-config-to-webpack-plugin';
import { inventoryComposePlugins } from './inventory';

export default function update(tree: Tree) {
  return migrateRemovedExecutors(
    tree,
    [
      '@nx/webpack:webpack',
      '@nx/webpack:dev-server',
      '@nrwl/webpack:webpack',
      '@nrwl/webpack:dev-server',
    ],
    async (tree, options) => {
      await convertHelperConfigs(tree);
      const { convertToInferred } =
        require('../../generators/convert-to-inferred/convert-to-inferred') as typeof import('../../generators/convert-to-inferred/convert-to-inferred');
      return convertToInferred(tree, options);
    }
  );
}

// convert-to-inferred skips configs built on the removed helpers, so convert
// those first. migrate-compose-plugins reports the `.old` configs left behind.
async function convertHelperConfigs(tree: Tree) {
  for (const usage of inventoryComposePlugins(tree)) {
    if (!usage.usesExecutor || !usage.usesHelpers) continue;
    // Left for the Module Federation migration, like migrate-compose-plugins.
    if (usage.usesModuleFederation) continue;
    try {
      await convertConfigToWebpackPluginGenerator(tree, {
        project: usage.name,
        skipFormat: true,
      });
    } catch (e) {
      logger.warn(
        `Could not convert the webpack config helpers in ${usage.name}: ${(e as Error).message}`
      );
    }
  }
}
