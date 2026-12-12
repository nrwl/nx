import { acknowledgeBuildScripts } from '@nx/devkit/internals/workspace';
import { addPlugin } from '@nx/devkit/internals/generators';
import {
  addDependenciesToPackageJson,
  formatFiles,
  GeneratorCallback,
  removeDependenciesFromPackageJson,
  runTasksInSerial,
  Tree,
} from '@nx/devkit/generators';
import { createProjectGraphAsync } from '@nx/devkit/project-graph';
import { detectPackageManager } from '@nx/devkit/workspace';
import { createNodesV2 } from '../../plugins/plugin';
import {
  assertSupportedDetoxVersion,
  detoxVersion,
  nxVersion,
} from '../../utils/versions';
import { Schema } from './schema';

export function detoxInitGenerator(host: Tree, schema: Schema) {
  return detoxInitGeneratorInternal(host, schema);
}

export async function detoxInitGeneratorInternal(host: Tree, schema: Schema) {
  assertSupportedDetoxVersion(host);

  const tasks: GeneratorCallback[] = [];

  if (!schema.skipPackageJson) {
    tasks.push(moveDependency(host));
    tasks.push(updateDependencies(host, schema));
  }

  await addPlugin(
    host,
    await createProjectGraphAsync(),
    '@nx/detox/plugin',
    createNodesV2,
    {
      buildTargetName: ['build', 'detox:build', 'detox-build'],
      startTargetName: ['start', 'detox:start', 'detox-start'],
      testTargetName: ['test', 'detox:test', 'detox-test'],
      buildDepsTargetName: [
        'build-deps',
        'detox:build-deps',
        'detox-build-deps',
      ],
      watchDepsTargetName: [
        'watch-deps',
        'detox:watch-deps',
        'detox-watch-deps',
      ],
    },
    schema.updatePackageScripts ?? false
  );

  if (!schema.skipFormat) {
    await formatFiles(host);
  }

  return runTasksInSerial(...tasks);
}

export function updateDependencies(host: Tree, schema: Schema) {
  // The user explicitly asked for detox, and its postinstall builds the
  // framework cache it needs to run at all, so enable it. npm and yarn run it
  // unconditionally. Transitive deps stay denied: dtrace-provider (via
  // bunyan) falls back to a no-op when its build fails, and jest-resolve (via
  // @nx/detox's @nx/jest dependency) brings unrs-resolver and, from jest
  // 30.5.0, a jest-haste-map that depends on @parcel/watcher.
  acknowledgeBuildScripts(host, detectPackageManager(host.root), {
    detox: true,
    'dtrace-provider': false,
    '@parcel/watcher': false,
    'unrs-resolver': false,
  });
  return addDependenciesToPackageJson(
    host,
    {},
    {
      '@nx/detox': nxVersion,
      detox: detoxVersion,
    },
    undefined,
    schema.keepExistingVersions ?? true
  );
}

function moveDependency(host: Tree) {
  return removeDependenciesFromPackageJson(host, ['@nx/detox'], []);
}

export default detoxInitGenerator;
