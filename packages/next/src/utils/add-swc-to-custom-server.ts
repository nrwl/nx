import {
  Tree,
  addDependenciesToPackageJson,
  installPackagesTask,
  readJson,
} from '@nx/devkit/generators';
import { joinPathFragments } from '@nx/devkit/utils';
import {
  acknowledgeSwcBuildScripts,
  swcCliVersion,
  swcCoreVersion,
  swcNodeVersion,
  swcHelpersVersion,
  addSwcConfig,
} from '@nx/js/internal';
export function configureForSwc(
  tree: Tree,
  projectRoot: string,
  swcConfigName = '.swcrc',
  additonalExludes: string[] = []
) {
  const swcConfigPath = joinPathFragments(projectRoot, swcConfigName);
  const rootPackageJson = readJson(tree, 'package.json');

  const hasSwcDepedency =
    rootPackageJson.dependencies?.['@swc/core'] ||
    rootPackageJson.devDependencies?.['@swc/core'];

  const hasSwcCliDependency =
    rootPackageJson.dependencies?.['@swc/cli'] ||
    rootPackageJson.devDependencies?.['@swc/cli'];

  if (!tree.exists(swcConfigPath)) {
    // We need to create a swc config file specific for custom server
    addSwcConfig(tree, projectRoot, 'commonjs', false, swcConfigName, [
      ...additonalExludes,
      '.*.d.ts$',
    ]);
  }

  if (!hasSwcDepedency || !hasSwcCliDependency) {
    addSwcDependencies(tree);
  }
  return () => installPackagesTask(tree);
}

function addSwcDependencies(tree: Tree) {
  acknowledgeSwcBuildScripts(tree);
  return addDependenciesToPackageJson(
    tree,
    {
      '@swc/helpers': swcHelpersVersion,
    },
    {
      '@swc-node/register': swcNodeVersion,
      '@swc/cli': swcCliVersion,
      '@swc/core': swcCoreVersion,
    },
    undefined,
    true
  );
}
