import { type Tree } from '@nx/devkit/generators';
import { assertSupportedPackageVersion } from '@nx/devkit/internals/utils';
import { minSupportedEslintVersion } from './versions';

export function assertSupportedEslintVersion(tree: Tree): void {
  assertSupportedPackageVersion(tree, 'eslint', minSupportedEslintVersion);
}
