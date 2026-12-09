import { createProjectGraphAsync } from '@nx/devkit/project-graph';
import { GeneratorCallback, Tree } from '@nx/devkit/generators';
import { addPlugin } from '@nx/devkit/internals/generators';

import { createNodesV2 } from '../../plugins/plugin';
import { InitSchema } from './schema';
import { updateDependencies } from './lib/utils';
import { assertSupportedNuxtVersion } from '../../utils/assert-supported-nuxt-version';

export async function nuxtInitGenerator(host: Tree, schema: InitSchema) {
  assertSupportedNuxtVersion(host);

  await addPlugin(
    host,
    await createProjectGraphAsync(),
    '@nx/nuxt/plugin',
    createNodesV2,
    {
      buildTargetName: ['build', 'nuxt:build', 'nuxt-build'],
      serveTargetName: ['serve', 'nuxt:serve', 'nuxt-serve'],
      buildDepsTargetName: ['build-deps', 'nuxt:build-deps', 'nuxt-build-deps'],
      watchDepsTargetName: ['watch-deps', 'nuxt:watch-deps', 'nuxt-watch-deps'],
    },
    schema.updatePackageScripts ?? false
  );

  let installTask: GeneratorCallback = () => {};
  if (!schema.skipPackageJson) {
    installTask = await updateDependencies(host, schema);
  }

  return installTask;
}

export default nuxtInitGenerator;
