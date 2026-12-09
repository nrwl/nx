import {
  ensurePackage,
  formatFiles,
  GeneratorCallback,
  readNxJson,
  runTasksInSerial,
  Tree,
  updateNxJson,
} from '@nx/devkit';
import { litInitGenerator } from '../init/init';
import { nxVersion } from '../../utils/versions';
import { updateLitTsConfigs } from '../../utils/lit-tsconfig';
import { Schema } from './schema';
import { normalizeOptions } from './lib/normalize-options';
import { createLitAppFiles } from './lib/create-lit-app-files';

export async function applicationGenerator(tree: Tree, schema: Schema) {
  return applicationGeneratorInternal(tree, schema);
}

function setDefaults(tree: Tree, options: Schema) {
  const nxJson = readNxJson(tree);
  if (!nxJson) {
    throw new Error('Cannot find nx.json');
  }
  nxJson.generators = nxJson.generators || {};
  nxJson.generators['@nx/lit:application'] = {
    style: options.style,
    linter: options.linter,
    unitTestRunner: options.unitTestRunner,
    e2eTestRunner: options.e2eTestRunner,
    ...nxJson.generators['@nx/lit:application'],
  };
  updateNxJson(tree, nxJson);
}

/**
 * Nx has no dedicated Lit scaffolding: a Lit app is a web-components app
 * (`@nx/web:application`, Vite bundler) whose root element is a
 * `LitElement`. This generator delegates to `@nx/web` for the project,
 * Vite build/serve targets, linting and test runners, then layers the
 * Lit-specific pieces on top: the `lit` dependency (via the init
 * generator), a `LitElement` root component and the tsconfig options
 * Lit's decorators require.
 */
export async function applicationGeneratorInternal(
  tree: Tree,
  schema: Schema
): Promise<GeneratorCallback> {
  const options = await normalizeOptions(tree, schema);
  const tasks: GeneratorCallback[] = [];

  tasks.push(
    await litInitGenerator(tree, {
      skipFormat: true,
      skipPackageJson: schema.skipPackageJson,
    })
  );

  const { applicationGenerator: webApplicationGenerator } = ensurePackage<
    typeof import('@nx/web')
  >('@nx/web', nxVersion);

  tasks.push(
    await webApplicationGenerator(tree, {
      directory: schema.directory,
      name: schema.name,
      prefix: options.prefix,
      style: options.style,
      bundler: 'vite',
      compiler: options.compiler,
      skipFormat: true,
      tags: schema.tags,
      unitTestRunner: options.unitTestRunner,
      inSourceTests: schema.inSourceTests,
      e2eTestRunner: options.e2eTestRunner,
      linter: schema.linter,
      formatter: schema.formatter,
      enableTypedLinting: schema.enableTypedLinting,
      strict: schema.strict,
      useProjectJson: schema.useProjectJson,
      port: schema.port,
    })
  );

  createLitAppFiles(tree, options);
  updateLitTsConfigs(tree, options.appProjectRoot, [
    'tsconfig.json',
    'tsconfig.app.json',
  ]);

  setDefaults(tree, options);

  if (!schema.skipFormat) {
    await formatFiles(tree);
  }

  return runTasksInSerial(...tasks);
}

export default applicationGenerator;
