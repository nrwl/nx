import { assertValidPluginManifest } from '@nx/devkit/internal-testing-utils';

describe('webpack nx-plugin.json', () => {
  assertValidPluginManifest(__dirname, {
    './plugin': () => import('./plugin'),
  });
});
