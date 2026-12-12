import { type Tree } from '@nx/devkit/generators';
import { assertSupportedPackageVersion } from '@nx/devkit/internals/utils';
import { supportedVersions } from './backward-compatible-versions';

const minSupportedAngularMajor = Math.min(...supportedVersions);

export function assertSupportedAngularVersion(tree: Tree): void {
  assertSupportedPackageVersion(
    tree,
    '@angular/core',
    `${minSupportedAngularMajor}.0.0`
  );
}
