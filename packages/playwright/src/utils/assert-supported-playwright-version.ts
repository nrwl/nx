import { type Tree } from '@nx/devkit/generators';
import { assertSupportedPackageVersion } from '@nx/devkit/internals/utils';
import { minSupportedPlaywrightVersion } from './versions';

export function assertSupportedPlaywrightVersion(tree: Tree): void {
  assertSupportedPackageVersion(
    tree,
    '@playwright/test',
    minSupportedPlaywrightVersion
  );
}
