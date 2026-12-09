import { addDependenciesToPackageJson, Tree } from '@nx/devkit/generators';
import { detectPackageManager } from '@nx/devkit/workspace';
import { acknowledgeBuildScripts } from '@nx/devkit/internals/workspace';
import {
  swcCliVersion,
  swcCoreVersion,
  swcHelpersVersion,
  swcNodeVersion,
} from '../versions';

// @swc/core's postinstall only installs a wasm fallback for platforms not
// covered by its prebuilt optional dependencies, so skip it.
const swcAllowBuilds = { '@swc/core': false };

export function acknowledgeSwcBuildScripts(tree: Tree): void {
  acknowledgeBuildScripts(
    tree,
    detectPackageManager(tree.root),
    swcAllowBuilds
  );
}

export function getSwcDependencies(): {
  dependencies: Record<string, string>;
  devDependencies: Record<string, string>;
} {
  const dependencies = {
    '@swc/helpers': swcHelpersVersion,
  };
  const devDependencies = {
    '@swc/core': swcCoreVersion,
    '@swc/cli': swcCliVersion,
  };

  return { dependencies, devDependencies };
}

export function addSwcDependencies(tree: Tree) {
  const { dependencies, devDependencies } = getSwcDependencies();

  acknowledgeSwcBuildScripts(tree);
  return addDependenciesToPackageJson(
    tree,
    dependencies,
    devDependencies,
    undefined,
    true
  );
}

export function addSwcRegisterDependencies(tree: Tree) {
  acknowledgeSwcBuildScripts(tree);
  return addDependenciesToPackageJson(
    tree,
    {},
    { '@swc-node/register': swcNodeVersion, '@swc/core': swcCoreVersion },
    undefined,
    true
  );
}
