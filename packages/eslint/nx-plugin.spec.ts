import { assertValidPluginManifest } from '@nx/devkit/internal-testing-utils';

describe('eslint nx-plugin.json', () => {
  assertValidPluginManifest(__dirname, {
    './plugin': () => import('./plugin'),
  });
});
