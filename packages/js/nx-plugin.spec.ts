import { assertValidPluginManifest } from '@nx/devkit/internal-testing-utils';

describe('js nx-plugin.json', () => {
  assertValidPluginManifest(__dirname, {
    './typescript': () => import('./typescript'),
    './node': () => import('./node'),
    './tsx': () => import('./tsx'),
  });
});
