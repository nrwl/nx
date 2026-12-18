export { resolveInstalledPackage } from 'nx/src/devkit-internals/installed-packages';
export {
  getDeclaredPackageVersion,
  getInstalledPackageVersion,
  getInstalledPackageVersionFromGraph,
  getInstalledPackageVersionFromTree,
} from '../src/utils/installed-version';
export {
  getResolvedPackageVersion,
  getSatisfyingInstalledPackageVersion,
} from '../src/utils/version-floor';
export {
  getNxRequirePaths,
  readModulePackageJson,
} from 'nx/src/devkit-internals/installed-packages';
