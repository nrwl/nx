import { assertValidPluginManifest } from '@nx/devkit/internal-testing-utils';

describe('rsbuild nx-plugin.json', () => {
  assertValidPluginManifest(__dirname, {
    '.': () => import('./index'),
  });
});
