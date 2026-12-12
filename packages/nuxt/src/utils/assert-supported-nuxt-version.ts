import { type Tree } from '@nx/devkit/generators';
import { assertSupportedPackageVersion } from '@nx/devkit/internals/utils';
import { minSupportedNuxtVersion } from './versions';

export function assertSupportedNuxtVersion(tree: Tree): void {
  assertSupportedPackageVersion(tree, 'nuxt', minSupportedNuxtVersion);
}
