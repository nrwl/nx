import { assertSupportedInstalledPackageVersion } from '@nx/devkit/internals/utils';
import { minSupportedRspackCoreVersion } from './versions';

export function assertSupportedRspackCoreVersion(): void {
  assertSupportedInstalledPackageVersion(
    '@rspack/core',
    minSupportedRspackCoreVersion
  );
}
