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
      const ranAnyway = () => {
        throw new Error('the real hook ran');
      };
      vi.doMock('./src/plugin/nodes', () => ({
        createNodes: ['**/*', ranAnyway],
      }));
      vi.doMock('./src/plugin/dependencies', () => ({
        createDependencies: ranAnyway,
      }));
      try {
        const plugin = await import('./index');

        expect(await plugin.createNodes[1](['file'], {}, {} as any)).toEqual(
          []
        );
        expect(await plugin.createDependencies({}, {} as any)).toEqual([]);
      } finally {
        vi.doUnmock('./src/plugin/nodes');
        vi.doUnmock('./src/plugin/dependencies');
      }
    });
  });
});
