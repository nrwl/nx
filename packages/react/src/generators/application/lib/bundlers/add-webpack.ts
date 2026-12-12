import { type Tree, ensurePackage } from '@nx/devkit/generators';
import { nxVersion } from '../../../../utils/versions';
import { Schema, NormalizedSchema } from '../../schema';

export async function initWebpack(
  tree: Tree,
  options: NormalizedSchema<Schema>,
  tasks: any[]
) {
  const { webpackInitGenerator } = ensurePackage<typeof import('@nx/webpack')>(
    '@nx/webpack',
    nxVersion
  );
  const webpackInitTask = await webpackInitGenerator(tree, {
    skipPackageJson: options.skipPackageJson,
    skipFormat: true,
  });
  tasks.push(webpackInitTask);
  if (!options.skipPackageJson) {
    const {
      ensureDependencies,
    }: typeof import('@nx/webpack/internal') = require('@nx/webpack/internal');
    tasks.push(ensureDependencies(tree, { uiFramework: 'react' }));
  }
}
