import { type Tree } from '@nx/devkit/generators';
import { assertSupportedPackageVersion } from '@nx/devkit/internals/utils';
import { minSupportedExpressVersion } from './versions';

export function assertSupportedExpressVersion(tree: Tree): void {
  assertSupportedPackageVersion(tree, 'express', minSupportedExpressVersion);
}
