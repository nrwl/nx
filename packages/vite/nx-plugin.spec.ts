import { assertValidPluginManifest } from '@nx/devkit/internal-testing-utils';

describe('vite nx-plugin.json', () => {
  assertValidPluginManifest(__dirname, {
    './plugin': () => import('./plugin'),
  });
});
