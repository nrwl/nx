import {
  ensurePackage,
  formatFiles,
  GeneratorCallback,
  runTasksInSerial,
  Tree,
} from '@nx/devkit';
import { litInitGenerator } from '../init/init';
import { nxVersion } from '../../utils/versions';
import { updateLitTsConfigs } from '../../utils/lit-tsconfig';
import { Schema } from './schema';
import { normalizeOptions } from './lib/normalize-options';
import { createLibraryFiles } from './lib/create-library-files';

/**
 * A Lit library is a buildable/publishable JS library (`@nx/js:library`,
 * Vite bundler) exporting `LitElement` components. This generator
 * delegates scaffolding to `@nx/js`, then adds the Lit pieces: the `lit`
 * dependency, an example element exported from the barrel, and the
 * tsconfig options Lit's decorators require.
 */
export async function libraryGenerator(tree: Tree, schema: Schema) {
  return libraryGeneratorInternal(tree, schema);
}

export async function libraryGeneratorInternal(
  tree: Tree,
  schema: Schema
): Promise<GeneratorCallback> {
  if (schema.publishable === true && !schema.importPath) {
    throw new Error(
      `For publishable libs you have to provide a proper "--importPath" which needs to be a valid npm package name (e.g. my-awesome-lib or @myorg/my-lib)`
    );
  }

  const options = await normalizeOptions(tree, schema);
  const tasks: GeneratorCallback[] = [];

  tasks.push(
    await litInitGenerator(tree, {
      skipFormat: true,
      skipPackageJson: schema.skipPackageJson,
    })
  );

  const { libraryGenerator: jsLibraryGenerator } = ensurePackage<
    typeof import('@nx/js')
  >('@nx/js', nxVersion);

  tasks.push(
    await jsLibraryGenerator(tree, {
      directory: schema.directory,
      name: schema.name,
      importPath: schema.importPath,
      tags: schema.tags,
      unitTestRunner: options.unitTestRunner,
      linter: schema.linter,
      formatter: schema.formatter,
      publishable: schema.publishable,
      buildable: schema.buildable ?? true,
      bundler: 'vite',
      strict: schema.strict,
      js: schema.js,
      skipFormat: true,
      skipPackageJson: schema.skipPackageJson,
      enableTypedLinting: schema.enableTypedLinting,
      useProjectJson: schema.useProjectJson,
    })
  );

  createLibraryFiles(tree, options);
  updateLitTsConfigs(tree, options.projectRoot, [
    'tsconfig.json',
    'tsconfig.lib.json',
  ]);

  if (!schema.skipFormat) {
    await formatFiles(tree);
  }

  return runTasksInSerial(...tasks);
}

export default libraryGenerator;
