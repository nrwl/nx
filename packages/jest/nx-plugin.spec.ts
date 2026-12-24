import { assertValidPluginManifest } from '@nx/devkit/internal-testing-utils';

describe('jest nx-plugin.json', () => {
  assertValidPluginManifest(__dirname, {
    './plugin': () => import('./plugin'),
  });
});
