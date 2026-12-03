import { assertValidPluginManifest } from '@nx/devkit/internal-testing-utils';

describe('cypress nx-plugin.json', () => {
  assertValidPluginManifest(__dirname, {
    './plugin': () => import('./plugin'),
  });
});
