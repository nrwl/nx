import { assertValidPluginManifest } from '@nx/devkit/internal-testing-utils';

describe('react nx-plugin.json', () => {
  assertValidPluginManifest(__dirname, {
    './router-plugin': () => import('./router-plugin'),
  });
});
