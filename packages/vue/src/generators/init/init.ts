import {
  addDependenciesToPackageJson,
  formatFiles,
  GeneratorCallback,
  removeDependenciesFromPackageJson,
  runTasksInSerial,
  Tree,
} from '@nx/devkit/generators';
import { nxVersion, vueVersion } from '../../utils/versions';
import { assertSupportedVueVersion } from '../../utils/assert-supported-vue-version';
import { InitSchema } from './schema';

function updateDependencies(host: Tree, schema: InitSchema) {
  const tasks: GeneratorCallback[] = [];

  tasks.push(removeDependenciesFromPackageJson(host, ['@nx/vue'], []));
  tasks.push(
    addDependenciesToPackageJson(
      host,
      { vue: vueVersion },
      { '@nx/vue': nxVersion },
      undefined,
      schema.keepExistingVersions ?? true
    )
  );

  return runTasksInSerial(...tasks);
}

export async function vueInitGenerator(host: Tree, schema: InitSchema) {
  assertSupportedVueVersion(host);

  let installTask: GeneratorCallback = () => {};
  if (!schema.skipPackageJson) {
    installTask = updateDependencies(host, schema);
  }

  if (!schema.skipFormat) {
    await formatFiles(host);
  }

  return installTask;
}

export default vueInitGenerator;
