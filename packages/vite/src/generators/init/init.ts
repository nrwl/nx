import { addPlugin } from '@nx/devkit/internals/generators';
import { createProjectGraphAsync } from '@nx/devkit/project-graph';
import {
  formatFiles,
  GeneratorCallback,
  readNxJson,
  runTasksInSerial,
  Tree,
  updateNxJson,
} from '@nx/devkit/generators';

import { ensureTypescriptPlugin } from '@nx/js/internal';
import { setupPathsPlugin } from '../setup-paths-plugin/setup-paths-plugin';
import { createNodesV2 } from '../../plugins/plugin';
import { InitGeneratorSchema } from './schema';
import { checkDependenciesInstalled, moveToDevDependencies } from './lib/utils';
import { ignoreViteTempFiles } from '../../utils/ignore-vite-temp-files';
import { assertSupportedViteVersion } from '../../utils/assert-supported-vite-version';

export function updateNxJsonSettings(tree: Tree) {
  const nxJson = readNxJson(tree) ?? {};

  const namedInputs = nxJson.namedInputs;
  const productionFileSet = namedInputs?.production;
  if (namedInputs && productionFileSet) {
    productionFileSet.push(
      '!{projectRoot}/**/?(*.)+(spec|test).[jt]s?(x)?(.snap)',
      '!{projectRoot}/tsconfig.spec.json',
      '!{projectRoot}/src/test-setup.[jt]s'
    );

    namedInputs.production = Array.from(new Set(productionFileSet));
  }

  updateNxJson(tree, nxJson);
}

export function initGenerator(tree: Tree, schema: InitGeneratorSchema) {
  return initGeneratorInternal(tree, schema);
}

export async function initGeneratorInternal(
  tree: Tree,
  schema: InitGeneratorSchema
) {
  assertSupportedViteVersion(tree);

  await addPlugin(
    tree,
    await createProjectGraphAsync(),
    '@nx/vite/plugin',
    createNodesV2,
    {
      buildTargetName: ['build', 'vite:build', 'vite-build'],
      serveTargetName: ['serve', 'vite:serve', 'vite-serve'],
      devTargetName: ['dev', 'vite:dev', 'vite-dev'],
      previewTargetName: ['preview', 'vite:preview', 'vite-preview'],
      serveStaticTargetName: [
        'serve-static',
        'vite:serve-static',
        'vite-serve-static',
      ],
      typecheckTargetName: ['typecheck', 'vite:typecheck', 'vite-typecheck'],
      buildDepsTargetName: ['build-deps', 'vite:build-deps', 'vite-build-deps'],
      watchDepsTargetName: ['watch-deps', 'vite:watch-deps', 'vite-watch-deps'],
    },
    schema.updatePackageScripts ?? false
  );
  await ensureTypescriptPlugin(
    tree,
    schema.updatePackageScripts,
    '@nx/vite/plugin'
  );

  updateNxJsonSettings(tree);
  await ignoreViteTempFiles(tree, schema.projectRoot);

  const tasks: GeneratorCallback[] = [];
  if (!schema.skipPackageJson) {
    tasks.push(moveToDevDependencies(tree));
    tasks.push(await checkDependenciesInstalled(tree, schema));
  }

  if (schema.setupPathsPlugin) {
    await setupPathsPlugin(tree, { skipFormat: true });
  }

  if (!schema.skipFormat) {
    await formatFiles(tree);
  }

  return runTasksInSerial(...tasks);
}

export default initGenerator;
