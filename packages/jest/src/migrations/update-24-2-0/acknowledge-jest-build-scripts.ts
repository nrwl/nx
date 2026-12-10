import { detectPackageManager, type Tree } from '@nx/devkit';
import { acknowledgeBuildScripts } from '@nx/devkit/internal';

export default async function update(tree: Tree) {
  // jest-haste-map 30.5 depends on @parcel/watcher, which ships prebuilt, so
  // its build script can be skipped.
  acknowledgeBuildScripts(tree, detectPackageManager(tree.root), {
    '@parcel/watcher': false,
  });
}
