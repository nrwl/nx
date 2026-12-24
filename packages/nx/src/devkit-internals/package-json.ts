// nx internals for @nx/devkit. See ../devkit-internals.ts for the version rules.
export { getGlobPatternsFromPackageManagerWorkspaces } from '../plugins/package-json';

export {
  buildPackageJsonPatterns,
  buildPackageJsonWorkspacesMatcher,
} from '../plugins/package-json/create-nodes';

export type {
  PackageJson,
  PackageJsonDependencySection,
} from '../utils/package-json';
