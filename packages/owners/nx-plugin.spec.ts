import { assertValidPluginManifest } from '@nx/devkit/internal-testing-utils';

describe('owners nx-plugin.json', () => {
  assertValidPluginManifest(__dirname, {
    '.': () => import('./src/index'),
  });
});
