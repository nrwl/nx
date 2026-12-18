// nx internals for @nx/devkit. See ../devkit-internals.ts for the version rules.
export {
  readModulePackageJson,
  installPackageToTmp,
  installPackageToTmpAsync,
} from '../utils/package-json';

export {
  getNxRequirePaths,
  resolveInstalledPackage,
} from '../utils/installation-directory';
