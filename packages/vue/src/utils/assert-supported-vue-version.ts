import { type Tree } from '@nx/devkit/generators';
import { assertSupportedPackageVersion } from '@nx/devkit/internals/utils';
import { minSupportedVueVersion } from './versions';

export function assertSupportedVueVersion(tree: Tree): void {
  assertSupportedPackageVersion(tree, 'vue', minSupportedVueVersion);
}
