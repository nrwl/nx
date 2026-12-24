import { assertValidPluginManifest } from '@nx/devkit/internal-testing-utils';

describe('rolldown nx-plugin.json', () => {
  assertValidPluginManifest(__dirname, {
    '.': () => import('./index'),
    './plugin': () => import('./plugin'),
  });
});
