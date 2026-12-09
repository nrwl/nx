import { acknowledgeBuildScripts } from '@nx/devkit/internals/workspace';
import { addPlugin } from '@nx/devkit/internals/generators';
import {
  addDependenciesToPackageJson,
  convertNxGenerator,
  GeneratorCallback,
  runTasksInSerial,
  Tree,
} from '@nx/devkit/generators';
import { createProjectGraphAsync } from '@nx/devkit/project-graph';
import { detectPackageManager } from '@nx/devkit/workspace';
import { initGenerator } from '@nx/js';
import { createNodes } from '../../../plugin';
import {
  lessLoaderVersion,
  nxVersion,
  reactRefreshVersion,
  sassEmbeddedVersion,
  sassLoaderVersion,
} from '../../utils/versions';
import { getRspackVersionsForInstalledMajor } from '../../utils/version-utils';
import { assertSupportedRspackVersion } from '../../utils/assert-supported-rspack-version';
import { InitGeneratorSchema } from './schema';

export async function rspackInitGenerator(
  tree: Tree,
  schema: InitGeneratorSchema
) {
  assertSupportedRspackVersion(tree);

  const tasks: GeneratorCallback[] = [];

  await addPlugin(
    tree,
    await createProjectGraphAsync(),
    '@nx/rspack/plugin',
    createNodes,
    {
      buildTargetName: [
        'build',
        'rspack:build',
        'build:rspack',
        'rspack-build',
        'build-rspack',
      ],
      serveTargetName: [
        'serve',
        'rspack:serve',
        'serve:rspack',
        'rspack-serve',
        'serve-rspack',
      ],
      serveStaticTargetName: [
        'serve-static',
        'rspack:serve-static',
        'rspack-serve-static',
      ],
      previewTargetName: [
        'preview',
        'rspack:preview',
        'preview:rspack',
        'rspack-preview',
        'preview-rspack',
      ],
      buildDepsTargetName: [
        'build-deps',
        'rspack:build-deps',
        'rspack-build-deps',
      ],
      watchDepsTargetName: [
        'watch-deps',
        'rspack:watch-deps',
        'rspack-watch-deps',
      ],
    },
    schema.updatePackageScripts ?? false
  );

  const jsInitTask = await initGenerator(tree, {
    ...schema,
    tsConfigName: schema.rootProject ? 'tsconfig.json' : 'tsconfig.base.json',
    skipFormat: true,
  });

  tasks.push(jsInitTask);

  const rspackVersions = getRspackVersionsForInstalledMajor(tree);
  const keepExistingVersions = schema.keepExistingVersions ?? true;

  const devDependencies: Record<string, string> = {
    '@rspack/core': rspackVersions.rspackCoreVersion,
    '@rspack/cli': rspackVersions.rspackCoreVersion,
    '@rspack/dev-server': rspackVersions.rspackDevServerVersion,
    ...(!schema.framework || schema.framework === 'react'
      ? {
          '@rspack/plugin-react-refresh':
            rspackVersions.rspackPluginReactRefreshVersion,
          'react-refresh': reactRefreshVersion,
        }
      : {}),
  };

  if (nxVersion !== '0.0.1') {
    // Ignored for local dev / e2e tests.
    devDependencies['@nx/rspack'] = nxVersion;
  }

  if (schema.style === 'less') {
    devDependencies['less-loader'] = lessLoaderVersion;
  }
  if (schema.style === 'scss') {
    devDependencies['sass-loader'] = sassLoaderVersion;
    devDependencies['sass-embedded'] = sassEmbeddedVersion;
  }

  if (schema.framework !== 'none' || schema.devServer) {
    devDependencies['@rspack/dev-server'] =
      rspackVersions.rspackDevServerVersion;
  }

  // @parcel/watcher's install script is only needed for opt-in source builds.
  acknowledgeBuildScripts(tree, detectPackageManager(tree.root), {
    '@parcel/watcher': false,
  });
  const installTask = addDependenciesToPackageJson(
    tree,
    {},
    devDependencies,
    undefined,
    keepExistingVersions
  );
  tasks.push(installTask);

  return runTasksInSerial(...tasks);
}

export default rspackInitGenerator;

export const rspackInitSchematic = convertNxGenerator(rspackInitGenerator);
