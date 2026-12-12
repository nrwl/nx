import { type Tree } from '@nx/devkit/generators';
import { assertSupportedPackageVersion } from '@nx/devkit/internals/utils';

export function assertSupportedRemixVersion(tree: Tree): void {
  assertSupportedPackageVersion(tree, '@remix-run/dev', '2.0.0');
}
