import { addDependenciesToPackageJson, Tree } from '@nx/devkit/generators';
import { tsLibVersion } from '../versions';

export function addTsLibDependencies(tree: Tree) {
  return addDependenciesToPackageJson(
    tree,
    {
      tslib: tsLibVersion,
    },
    {}
  );
}
