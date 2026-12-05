import { assertValidPluginManifest } from '@nx/devkit/internal-testing-utils';

describe('react-native nx-plugin.json', () => {
  assertValidPluginManifest(__dirname, {
    './plugin': () => import('./plugin'),
  });
});
