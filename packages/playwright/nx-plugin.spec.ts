import { assertValidPluginManifest } from '@nx/devkit/internal-testing-utils';

describe('playwright nx-plugin.json', () => {
  assertValidPluginManifest(__dirname, {
    './plugin': () => import('./plugin'),
  });
});
