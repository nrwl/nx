import { type Tree } from '@nx/devkit/generators';
import { assertSupportedPackageVersion } from '@nx/devkit/internals/utils';
import { minSupportedTypescriptVersion } from './versions';

export function assertSupportedTypescriptVersion(tree: Tree): void {
  assertSupportedPackageVersion(
    tree,
    'typescript',
    minSupportedTypescriptVersion
  );
}
