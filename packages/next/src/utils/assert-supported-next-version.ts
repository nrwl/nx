import { type Tree } from '@nx/devkit/generators';
import { assertSupportedPackageVersion } from '@nx/devkit/internals/utils';
import { minSupportedNextVersion } from './versions';

export function assertSupportedNextVersion(tree: Tree): void {
  assertSupportedPackageVersion(tree, 'next', minSupportedNextVersion);
}
