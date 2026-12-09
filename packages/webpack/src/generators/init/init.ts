import { acknowledgeBuildScripts } from '@nx/devkit/internals/workspace';
import { addPlugin } from '@nx/devkit/internals/generators';
import {
  addDependenciesToPackageJson,
  formatFiles,
  GeneratorCallback,
  Tree,
} from '@nx/devkit/generators';
import { detectPackageManager } from '@nx/devkit/workspace';
import { createProjectGraphAsync } from '@nx/devkit/project-graph';
import { createNodesV2 } from '../../plugins/plugin';
import {
  nxVersion,
  webpackCliVersion,
  webpackVersion,
  assertSupportedWebpackVersion,
  versions,
} from '../../utils/versions';
import { Schema } from './schema';

export function webpackInitGenerator(tree: Tree, schema: Schema) {
  return webpackInitGeneratorInternal(tree, schema);
}

export async function webpackInitGeneratorInternal(tree: Tree, schema: Schema) {
  assertSupportedWebpackVersion(tree);

  await addPlugin(
    tree,
    await createProjectGraphAsync(),
    '@nx/webpack/plugin',
    createNodesV2,
    {
      buildTargetName: [
        'build',
        'webpack:build',
        'build:webpack',
        'webpack-build',
        'build-webpack',
      ],
      serveTargetName: [
        'serve',
        'webpack:serve',
        'serve:webpack',
        'webpack-serve',
        'serve-webpack',
      ],
      previewTargetName: [
        'preview',
        'webpack:preview',
        'preview:webpack',
        'webpack-preview',
        'preview-webpack',
      ],
      buildDepsTargetName: [
        'build-deps',
        'webpack:build-deps',
        'webpack-build-deps',
      ],
      watchDepsTargetName: [
        'watch-deps',
        'webpack:watch-deps',
        'webpack-watch-deps',
      ],
      serveStaticTargetName: [
        'serve-static',
        'webpack:serve-static',
        'serve-static:webpack',
        'webpack-serve-static',
        'serve-static-webpack',
      ],
    },
    schema.updatePackageScripts ?? false
  );

  let installTask: GeneratorCallback = () => {};
  if (!schema.skipPackageJson) {
    // webpack and webpack-dev-server are peer dependencies needed at the
    // user's runtime.
    const devDependencies = {
      '@nx/webpack': nxVersion,
      '@nx/web': nxVersion,
      webpack: webpackVersion,
      'webpack-dev-server': versions(tree).webpackDevServerVersion,
      // The inferred plugin runs the `webpack-cli` binary.
      'webpack-cli': webpackCliVersion,
    };

    // @nx/webpack depends on sass, which pulls in @parcel/watcher. Its install
    // script only builds from source when npm_config_build_from_source is set,
    // so skip it.
    acknowledgeBuildScripts(tree, detectPackageManager(tree.root), {
      '@parcel/watcher': false,
    });
    installTask = addDependenciesToPackageJson(
      tree,
      {},
      devDependencies,
      undefined,
      schema.keepExistingVersions ?? true
    );
  }

  if (!schema.skipFormat) {
    await formatFiles(tree);
  }

  return installTask;
}

export default webpackInitGenerator;
