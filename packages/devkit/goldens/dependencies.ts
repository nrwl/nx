export * from 'nx/src/devkit-exports/dependencies';
export { installPackagesTask } from '../src/tasks/install-packages-task';
export { ensurePackage } from '../src/utils/ensure-package';
export {
  addDependenciesToPackageJson,
  NX_VERSION,
  removeDependenciesFromPackageJson,
} from '../src/utils/package-json';
