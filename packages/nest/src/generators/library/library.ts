import type { GeneratorCallback, Tree } from '@nx/devkit/generators';
import { logShowProjectCommand } from '@nx/devkit/internals/generators';
import {
  formatFiles,
  readJson,
  runTasksInSerial,
  writeJson,
} from '@nx/devkit/generators';
import { joinPathFragments } from '@nx/devkit/utils';
import { libraryGenerator as jsLibraryGenerator } from '@nx/js';
import { assertSupportedNestJsVersion } from '../../utils/assert-supported-nestjs-version';
import { assertVitestSupported } from '../../utils/assert-vitest-supported';
import {
  assertJestSupported,
  configureJestForEsmOnlyNestJs,
  usesEsmOnlyNestJs,
} from '../../utils/unit-test-runner';
import { ensureDependencies } from '../../utils/ensure-dependencies';
import initGenerator from '../init/init';
import {
  addExportsToBarrelFile,
  addProject,
  createFiles,
  deleteFiles,
  normalizeOptions,
  toJsLibraryGeneratorOptions,
  updateTsConfig,
} from './lib';
import type { LibraryGeneratorOptions, NormalizedOptions } from './schema';

export async function libraryGenerator(
  tree: Tree,
  rawOptions: LibraryGeneratorOptions
): Promise<GeneratorCallback> {
  return await libraryGeneratorInternal(tree, {
    useProjectJson: true,
    ...rawOptions,
  });
}

export async function libraryGeneratorInternal(
  tree: Tree,
  rawOptions: LibraryGeneratorOptions
): Promise<GeneratorCallback> {
  assertSupportedNestJsVersion(tree);

  const options = await normalizeOptions(tree, rawOptions);

  if (options.unitTestRunner === 'jest') {
    assertJestSupported(tree);
  }
  if (options.unitTestRunner === 'vitest') {
    assertVitestSupported(tree);
  }

  const jsLibraryTask = await jsLibraryGenerator(
    tree,
    toJsLibraryGeneratorOptions(options)
  );
  updatePackageJson(tree, options);
  const initTask = await initGenerator(tree, rawOptions);
  const depsTask = ensureDependencies(tree);
  deleteFiles(tree, options);
  createFiles(tree, options);
  addExportsToBarrelFile(tree, options);
  updateTsConfig(tree, options);
  addProject(tree, options);
  const jestTask =
    options.unitTestRunner === 'jest' && usesEsmOnlyNestJs(tree)
      ? configureJestForEsmOnlyNestJs(tree, options.projectName)
      : () => {};

  if (!options.skipFormat) {
    await formatFiles(tree);
  }

  return runTasksInSerial(
    ...[
      jsLibraryTask,
      initTask,
      depsTask,
      jestTask,
      () => {
        logShowProjectCommand(options.projectName);
      },
    ]
  );
}

export default libraryGenerator;

function updatePackageJson(tree: Tree, options: NormalizedOptions) {
  const packageJsonPath = joinPathFragments(
    options.projectRoot,
    'package.json'
  );
  if (!tree.exists(packageJsonPath)) {
    return;
  }

  const packageJson = readJson(tree, packageJsonPath);

  if (packageJson.type === 'module') {
    // The @nx/js:lib generator can set the type to 'module' which would
    // potentially break consumers of the library.
    delete packageJson.type;
  }

  writeJson(tree, packageJsonPath, packageJson);
}
