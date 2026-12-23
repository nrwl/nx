import { assertValidPluginManifest } from '@nx/devkit/internal-testing-utils';

describe('storybook nx-plugin.json', () => {
  assertValidPluginManifest(__dirname, {
    './plugin': () => import('./plugin'),
  });
});
