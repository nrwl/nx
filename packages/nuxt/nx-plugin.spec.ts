import { assertValidPluginManifest } from '@nx/devkit/internal-testing-utils';

describe('nuxt nx-plugin.json', () => {
  assertValidPluginManifest(__dirname, {
    './plugin': () => import('./plugin'),
  });
});
