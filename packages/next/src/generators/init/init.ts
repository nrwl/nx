import { acknowledgeBuildScripts } from '@nx/devkit/internals/workspace';
import { addPlugin } from '@nx/devkit/internals/generators';
import {
  addDependenciesToPackageJson,
  removeDependenciesFromPackageJson,
  runTasksInSerial,
  type GeneratorCallback,
  type Tree,
} from '@nx/devkit/generators';
import { detectPackageManager } from '@nx/devkit/workspace';
import { createProjectGraphAsync } from '@nx/devkit/project-graph';
import {
  getReactDependenciesVersionsToInstall,
  isReact18,
} from '@nx/react/internal';
import { coerce, major } from 'semver';
import { addGitIgnoreEntry } from '../../utils/add-gitignore-entry';
import { nxVersion } from '../../utils/versions';
import { getNextDependenciesVersionsToInstall } from '../../utils/version-utils';
import { assertSupportedNextVersion } from '../../utils/assert-supported-next-version';
import type { InitSchema } from './schema';

async function updateDependencies(host: Tree, schema: InitSchema) {
  const tasks: GeneratorCallback[] = [];

  tasks.push(removeDependenciesFromPackageJson(host, ['@nx/next'], []));

  const versions = await getNextDependenciesVersionsToInstall(
    host,
    await isReact18(host)
  );
  const reactVersions = await getReactDependenciesVersionsToInstall(host);

  // next 15+ pulls in sharp, whose install script only compiles from source
  // against a system libvips and is otherwise a no-op; the prebuilt binaries
  // ship via optional dependencies, so skip it.
  const nextVersion = coerce(versions.next);
  if (!nextVersion) {
    throw new Error(`Invalid Next.js version: ${versions.next}`);
  }
  if (major(nextVersion) >= 15) {
    acknowledgeBuildScripts(host, detectPackageManager(host.root), {
      sharp: false,
    });
  }

  tasks.push(
    addDependenciesToPackageJson(
      host,
      {
        next: versions.next,
        react: reactVersions.react,
        'react-dom': reactVersions['react-dom'],
      },
      {
        '@nx/next': nxVersion,
      },
      undefined,
      schema.keepExistingVersions ?? true
    )
  );

  return runTasksInSerial(...tasks);
}

export function nextInitGenerator(tree: Tree, schema: InitSchema) {
  return nextInitGeneratorInternal(tree, schema);
}

export async function nextInitGeneratorInternal(
  host: Tree,
  schema: InitSchema
) {
  assertSupportedNextVersion(host);

  const {
    createNodesV2,
  }: typeof import('../../plugins/plugin') = require('../../plugins/plugin');
  await addPlugin(
    host,
    await createProjectGraphAsync(),
    '@nx/next/plugin',
    createNodesV2,
    {
      startTargetName: ['start', 'next:start', 'next-start'],
      buildTargetName: ['build', 'next:build', 'next-build'],
      devTargetName: ['dev', 'next:dev', 'next-dev'],
      serveStaticTargetName: [
        'serve-static',
        'next:serve-static',
        'next-serve-static',
      ],
      buildDepsTargetName: ['build-deps', 'next:build-deps', 'next-build-deps'],
      watchDepsTargetName: ['watch-deps', 'next:watch-deps', 'next-watch-deps'],
    },
    schema.updatePackageScripts ?? false
  );

  addGitIgnoreEntry(host);

  let installTask: GeneratorCallback = () => {};
  if (!schema.skipPackageJson) {
    installTask = await updateDependencies(host, schema);
  }

  return installTask;
}

export default nextInitGenerator;
