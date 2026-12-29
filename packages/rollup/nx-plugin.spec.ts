import { assertValidPluginManifest } from '@nx/devkit/internal-testing-utils';

describe('rollup nx-plugin.json', () => {
  assertValidPluginManifest(__dirname, {
    './plugin': () => import('./plugin'),
  });
});
