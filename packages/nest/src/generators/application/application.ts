import type { GeneratorCallback, Tree } from '@nx/devkit/generators';
import { formatFiles, runTasksInSerial } from '@nx/devkit/generators';
import { applicationGenerator as nodeApplicationGenerator } from '@nx/node';

import { initGenerator } from '../init/init';
import {
  createFiles,
  normalizeOptions,
  toNodeApplicationGeneratorOptions,
  updateTsConfig,
} from './lib';
import type { ApplicationGeneratorOptions } from './schema';
import { assertSupportedNestJsVersion } from '../../utils/assert-supported-nestjs-version';
import { assertVitestSupported } from '../../utils/assert-vitest-supported';
import {
  assertJestSupported,
  configureJestForEsmOnlyNestJs,
  usesEsmOnlyNestJs,
} from '../../utils/unit-test-runner';
import { ensureDependencies } from '../../utils/ensure-dependencies';

export async function applicationGenerator(
  tree: Tree,
  rawOptions: ApplicationGeneratorOptions
): Promise<GeneratorCallback> {
  return await applicationGeneratorInternal(tree, {
    useProjectJson: true,
    ...rawOptions,
  });
}

export async function applicationGeneratorInternal(
  tree: Tree,
  rawOptions: ApplicationGeneratorOptions
): Promise<GeneratorCallback> {
  assertSupportedNestJsVersion(tree);

  const options = await normalizeOptions(tree, rawOptions);

  if (options.unitTestRunner === 'jest') {
    assertJestSupported(tree);
  }
  if (options.unitTestRunner === 'vitest') {
    assertVitestSupported(tree);
  }

  const tasks: GeneratorCallback[] = [];
  const initTask = await initGenerator(tree, {
    skipPackageJson: options.skipPackageJson,
    skipFormat: true,
  });
  tasks.push(initTask);
  const nodeApplicationTask = await nodeApplicationGenerator(
    tree,
    toNodeApplicationGeneratorOptions(options)
  );
  tasks.push(nodeApplicationTask);
  if (options.unitTestRunner === 'jest' && usesEsmOnlyNestJs(tree)) {
    tasks.push(configureJestForEsmOnlyNestJs(tree, options.appProjectName));
  }
  createFiles(tree, options);
  updateTsConfig(tree, options);

  if (!options.skipPackageJson) {
    // Install dependencies to root package.json
    tasks.push(ensureDependencies(tree));

    // Install dependencies to project's package.json (for PM Workspaces)
    if (tree.exists(`${options.appProjectRoot}/package.json`)) {
      tasks.push(ensureDependencies(tree, options.appProjectRoot));
    }
  }

  if (!options.skipFormat) {
    await formatFiles(tree);
  }

  return runTasksInSerial(...tasks);
}

export default applicationGenerator;
