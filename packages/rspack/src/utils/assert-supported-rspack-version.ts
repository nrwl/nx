import { type Tree } from '@nx/devkit/generators';
import { assertSupportedPackageVersion } from '@nx/devkit/internals/utils';
import { minSupportedRspackVersion } from './versions';

export function assertSupportedRspackVersion(tree: Tree): void {
  assertSupportedPackageVersion(
    tree,
    '@rspack/core',
    minSupportedRspackVersion
  );
}
