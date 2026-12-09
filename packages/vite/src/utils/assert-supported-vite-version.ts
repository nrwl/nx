import { type Tree } from '@nx/devkit/generators';
import { assertSupportedPackageVersion } from '@nx/devkit/internals/utils';
import { minSupportedViteVersion } from './versions';

export function assertSupportedViteVersion(tree: Tree): void {
  assertSupportedPackageVersion(tree, 'vite', minSupportedViteVersion);
}
