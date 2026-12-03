import { assertValidPluginManifest } from '@nx/devkit/internal-testing-utils';

describe('expo nx-plugin.json', () => {
  assertValidPluginManifest(__dirname, {
    './plugin': () => import('./plugin'),
  });
});
