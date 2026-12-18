import { assertValidPluginManifest } from '@nx/devkit/internal-testing-utils';

describe('gradle nx-plugin.json', () => {
  assertValidPluginManifest(__dirname, {
    '.': () => import('./index'),
  });

  describe('with NX_GRADLE_DISABLE', () => {
    beforeEach(() => {
      vi.resetModules();
      vi.stubEnv('NX_GRADLE_DISABLE', 'true');
    });
    afterEach(() => {
      vi.unstubAllEnvs();
      vi.resetModules();
    });

    assertValidPluginManifest(__dirname, {
      '.': () => import('./index'),
    });

    it('should create nothing', async () => {
      const plugin = await import('./index');

      expect(await plugin.createNodes[1](['file'], {}, {} as any)).toEqual([]);
      expect(await plugin.createDependencies({}, {} as any)).toEqual([]);
    });
  });
});
