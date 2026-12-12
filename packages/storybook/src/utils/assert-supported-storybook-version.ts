import { type Tree } from '@nx/devkit/generators';
import { assertSupportedPackageVersion } from '@nx/devkit/internals/utils';
import { minSupportedStorybookVersion } from './versions';

export function assertSupportedStorybookVersion(tree: Tree): void {
  assertSupportedPackageVersion(
    tree,
    'storybook',
    minSupportedStorybookVersion
  );
}
