import { assertValidPluginManifest } from '@nx/devkit/internal-testing-utils';

describe('vitest nx-plugin.json', () => {
  assertValidPluginManifest(__dirname, {
    '.': () => import('./index'),
  });
});
