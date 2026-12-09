import { type Tree } from '@nx/devkit/generators';
import { assertSupportedPackageVersion } from '@nx/devkit/internals/utils';
import { minSupportedCypressVersion } from './versions';

export function assertSupportedCypressVersion(tree: Tree): void {
  assertSupportedPackageVersion(tree, 'cypress', minSupportedCypressVersion);
}
