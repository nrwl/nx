import { assertValidPluginManifest } from '@nx/devkit/internal-testing-utils';

describe('detox nx-plugin.json', () => {
  assertValidPluginManifest(__dirname, {
    './plugin': () => import('./plugin'),
  });
});
