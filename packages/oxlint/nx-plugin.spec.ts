import { assertValidPluginManifest } from '@nx/devkit/internal-testing-utils';

describe('oxlint nx-plugin.json', () => {
  assertValidPluginManifest(__dirname, {
    '.': () => import('./index.js'),
  });
});
