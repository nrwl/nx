import { type Tree } from '@nx/devkit/generators';
import { assertSupportedPackageVersion } from '@nx/devkit/internals/utils';
import { minSupportedNestJsVersion } from './versions';

export function assertSupportedNestJsVersion(tree: Tree): void {
  assertSupportedPackageVersion(
    tree,
    '@nestjs/core',
    minSupportedNestJsVersion
  );
}
