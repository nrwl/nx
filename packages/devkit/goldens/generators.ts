export * from 'nx/src/devkit-exports/generators';
export { formatFiles } from '../src/generators/format-files';
export {
  generateFiles,
  OverwriteStrategy,
} from '../src/generators/generate-files';
export { toJS, ToJSOptions } from '../src/generators/to-js';
export { updateTsConfigsToJs } from '../src/generators/update-ts-configs-to-js';
export { runTasksInSerial } from '../src/generators/run-tasks-in-serial';
export { visitNotIgnoredFiles } from '../src/generators/visit-not-ignored-files';
export {
  addDependenciesToPackageJson,
  removeDependenciesFromPackageJson,
  ensurePackage,
  getDependencyVersionFromPackageJson,
  NX_VERSION,
} from '../src/utils/package-json';
export { installPackagesTask } from '../src/tasks/install-packages-task';
export {
  getWorkspaceLayout,
  extractLayoutDirectory,
} from '../src/utils/get-workspace-layout';
export type {
  StringChange,
  StringDeletion,
  StringInsertion,
} from '../src/utils/string-change';
export { applyChangesToString, ChangeType } from '../src/utils/string-change';
export { convertNxGenerator } from '../src/utils/invoke-nx-generator';
export { moveFilesToNewDirectory } from '../src/utils/move-dir';
