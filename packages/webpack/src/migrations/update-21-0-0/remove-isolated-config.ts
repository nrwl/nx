import { forEachExecutorOptions } from '@nx/devkit/internals/generators';
import {
  formatFiles,
  readProjectConfiguration,
  Tree,
  updateProjectConfiguration,
} from '@nx/devkit/generators';
import { WebpackExecutorOptions } from '../../executors/webpack/schema';

type LegacyWebpackExecutorOptions = WebpackExecutorOptions & {
  isolatedConfig?: boolean;
};

export default async function (tree: Tree) {
  forEachExecutorOptions<LegacyWebpackExecutorOptions>(
    tree,
    '@nx/webpack:webpack',
    (options, projectName, targetName, configurationName) => {
      // Only handle webpack config for default configuration
      if (configurationName) return;

      const projectConfiguration = readProjectConfiguration(tree, projectName);

      if (!options.webpackConfig) {
        delete options.isolatedConfig;
        options.webpackConfig = `${projectConfiguration.root}/webpack.config.js`;
        tree.write(
          options.webpackConfig,
          options.target === 'web'
            ? `
const { composePlugins, withNx, withWeb } = require('@nx/webpack');

// Nx plugins for webpack.
module.exports = composePlugins(withNx(), withWeb(), (config) => {
  // Note: This was added by an Nx migration. Webpack builds are required to have a corresponding Webpack config file.
  // See: https://nx.dev/recipes/webpack/webpack-config-setup
  return config;
});
`
            : `
const { composePlugins, withNx } = require('@nx/webpack');

// Nx plugins for webpack.
module.exports = composePlugins(withNx(), (config) => {
  // Note: This was added by an Nx migration. Webpack builds are required to have a corresponding Webpack config file.
  // See: https://nx.dev/recipes/webpack/webpack-config-setup
  return config;
});
        `
        );

        const target = projectConfiguration.targets?.[targetName];
        if (!target) {
          throw new Error(
            `Cannot find target "${targetName}" for project "${projectName}".`
          );
        }
        target.options = options;
        updateProjectConfiguration(tree, projectName, projectConfiguration);
      }
    }
  );

  await formatFiles(tree);
}
