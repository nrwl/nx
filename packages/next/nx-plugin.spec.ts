import { assertValidPluginManifest } from '@nx/devkit/internal-testing-utils';

describe('next nx-plugin.json', () => {
  assertValidPluginManifest(__dirname, {
    './plugin': () => import('./plugin'),
  });
});
