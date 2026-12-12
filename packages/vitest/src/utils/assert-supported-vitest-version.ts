import { type Tree } from '@nx/devkit/generators';
import { assertSupportedPackageVersion } from '@nx/devkit/internals/utils';
import { minSupportedVitestVersion } from './versions';

export function assertSupportedVitestVersion(tree: Tree): void {
  assertSupportedPackageVersion(tree, 'vitest', minSupportedVitestVersion);
}
