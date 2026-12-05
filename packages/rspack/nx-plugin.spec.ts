import { assertValidPluginManifest } from '@nx/devkit/internal-testing-utils';

describe('rspack nx-plugin.json', () => {
  assertValidPluginManifest(__dirname, {
    './plugin': () => import('./plugin'),
  });
});
