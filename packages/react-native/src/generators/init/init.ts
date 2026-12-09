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
import { createNodesV2 } from '../../../plugins/plugin';
import {
  nxVersion,
  reactDomVersion,
  reactVersion,
  versions,
  assertSupportedReactNativeVersion,
} from '../../utils/versions';
import { addGitIgnoreEntry } from './lib/add-git-ignore-entry';
import { Schema } from './schema';

export function reactNativeInitGenerator(host: Tree, schema: Schema) {
  return reactNativeInitGeneratorInternal(host, schema);
}

export async function reactNativeInitGeneratorInternal(
  host: Tree,
  schema: Schema
) {
  assertSupportedReactNativeVersion(host);

  addGitIgnoreEntry(host);

  await addPlugin(
    host,
    await createProjectGraphAsync(),
    '@nx/react-native/plugin',
    createNodesV2,
    {
      startTargetName: ['start', 'react-native:start', 'react-native-start'],
      upgradeTargetName: [
        'update',
        'react-native:update',
        'react-native-update',
      ],
      bundleTargetName: [
        'bundle',
        'react-native:bundle',
        'react-native-bundle',
      ],

      podInstallTargetName: [
        'pod-install',
        'react-native:pod-install',
        'react-native-pod-install',
      ],
      runIosTargetName: [
        'run-ios',
        'react-native:run-ios',
        'react-native-run-ios',
      ],
      runAndroidTargetName: [
        'run-android',
        'react-native:run-android',
        'react-native-run-android',
      ],
      buildIosTargetName: [
        'build-ios',
        'react-native:build-ios',
        'react-native-build-ios',
      ],
      buildAndroidTargetName: [
        'build-android',
        'react-native:build-android',
        'react-native-build-android',
      ],
      syncDepsTargetName: [
        'sync-deps',
        'react-native:sync-deps',
        'react-native-sync-deps',
      ],
    },
    schema.updatePackageScripts ?? false
  );

  const tasks: GeneratorCallback[] = [];
  if (!schema.skipPackageJson) {
    tasks.push(moveDependency(host));
    tasks.push(updateDependencies(host, schema));
  }

  if (!schema.skipFormat) {
    await formatFiles(host);
  }

  return runTasksInSerial(...tasks);
}

export function updateDependencies(host: Tree, schema: Schema) {
  const rnVersions = versions(host);
  // @nx/react-native optionally depends on @nx/detox, which depends on
  // @nx/jest, so jest-resolve is installed even without a jest setup. It
  // depends on unrs-resolver and, from jest 30.5.0, on a jest-haste-map that
  // depends on @parcel/watcher. Neither needs its build to run.
  acknowledgeBuildScripts(host, detectPackageManager(host.root), {
    '@parcel/watcher': false,
    'unrs-resolver': false,
  });

  return addDependenciesToPackageJson(
    host,
    {
      react: reactVersion,
      'react-dom': reactDomVersion,
      'react-native': rnVersions.reactNativeVersion,
    },
    {
      '@nx/react-native': nxVersion,
      'metro-config': rnVersions.metroVersion,
      'metro-resolver': rnVersions.metroVersion,
    },
    undefined,
    schema.keepExistingVersions ?? true
  );
}

function moveDependency(host: Tree) {
  return removeDependenciesFromPackageJson(host, ['@nx/react-native'], []);
}

export default reactNativeInitGenerator;
