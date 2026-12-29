import { assertValidPluginManifest } from '@nx/devkit/internal-testing-utils';

describe('docker nx-plugin.json', () => {
  assertValidPluginManifest(__dirname, {
    '.': () => import('./index'),
  });
});
