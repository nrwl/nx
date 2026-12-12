import { type Tree } from '@nx/devkit/generators';
import { assertSupportedPackageVersion } from '@nx/devkit/internals/utils';
import { minSupportedReactVersion } from './versions';

export function assertSupportedReactVersion(tree: Tree): void {
  assertSupportedPackageVersion(tree, 'react', minSupportedReactVersion);
}
