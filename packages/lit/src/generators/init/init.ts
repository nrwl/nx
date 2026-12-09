import {
  addDependenciesToPackageJson,
  formatFiles,
  GeneratorCallback,
  removeDependenciesFromPackageJson,
  runTasksInSerial,
  Tree,
} from '@nx/devkit';
import { litVersion, nxVersion } from '../../utils/versions';
import { InitSchema } from './schema';

function updateDependencies(tree: Tree, schema: InitSchema) {
  const tasks: GeneratorCallback[] = [];

  tasks.push(removeDependenciesFromPackageJson(tree, ['@nx/lit'], []));
  tasks.push(
    addDependenciesToPackageJson(
      tree,
      { lit: litVersion },
      { '@nx/lit': nxVersion },
      undefined,
      schema.keepExistingVersions ?? true
    )
  );

  return runTasksInSerial(...tasks);
}

export async function litInitGenerator(tree: Tree, schema: InitSchema) {
  let installTask: GeneratorCallback = () => {};
  if (!schema.skipPackageJson) {
    installTask = updateDependencies(tree, schema);
  }

  if (!schema.skipFormat) {
    await formatFiles(tree);
  }

  return installTask;
}

export default litInitGenerator;
