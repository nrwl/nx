import { addPlugin } from '@nx/devkit/internals/generators';
import {
  addDependenciesToPackageJson,
  formatFiles,
  GeneratorCallback,
  Tree,
} from '@nx/devkit/generators';
import { createProjectGraphAsync } from '@nx/devkit/project-graph';
import {
  nxVersion,
  rollupVersion,
  assertSupportedRollupVersion,
} from '../../utils/versions';
import { Schema } from './schema';
import { createNodesV2 } from '../../plugins/plugin';

export async function rollupInitGenerator(tree: Tree, schema: Schema) {
  assertSupportedRollupVersion(tree);

  let task: GeneratorCallback = () => {};

  if (!schema.skipPackageJson) {
    // Rollup is a peer dependency, so ensure it is installed.
    const devDependencies = {
      '@nx/rollup': nxVersion,
      rollup: rollupVersion,
    };
    task = addDependenciesToPackageJson(
      tree,
      {},
      devDependencies,
      undefined,
      schema.keepExistingVersions ?? true
    );
  }

  await addPlugin(
    tree,
    await createProjectGraphAsync(),
    '@nx/rollup/plugin',
    createNodesV2,
    {
      buildTargetName: ['build', 'rollup:build', 'rollup-build'],
      buildDepsTargetName: [
        'build-deps',
        'rollup:build-deps',
        'rollup-build-deps',
      ],
      watchDepsTargetName: [
        'watch-deps',
        'rollup:watch-deps',
        'rollup-watch-deps',
      ],
    },
    schema.updatePackageScripts ?? false
  );

  if (!schema.skipFormat) {
    await formatFiles(tree);
  }

  return task;
}

export default rollupInitGenerator;
