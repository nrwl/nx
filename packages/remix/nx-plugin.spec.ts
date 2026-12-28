import { assertValidPluginManifest } from '@nx/devkit/internal-testing-utils';

describe('remix nx-plugin.json', () => {
  assertValidPluginManifest(__dirname, {
    './plugin': () => import('./plugin'),
  });
});
