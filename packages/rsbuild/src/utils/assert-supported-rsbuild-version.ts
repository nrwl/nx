import { type Tree } from '@nx/devkit/generators';
import { assertSupportedPackageVersion } from '@nx/devkit/internals/utils';
import { minSupportedRsbuildVersion } from './versions';

export function assertSupportedRsbuildVersion(tree: Tree): void {
  assertSupportedPackageVersion(
    tree,
    '@rsbuild/core',
    minSupportedRsbuildVersion
  );
}
