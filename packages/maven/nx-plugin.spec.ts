import { assertValidPluginManifest } from '@nx/devkit/internal-testing-utils';

describe('maven nx-plugin.json', () => {
  assertValidPluginManifest(__dirname, {
    '.': () => import('./src/index'),
  });

  describe('with NX_MAVEN_DISABLE', () => {
    beforeEach(() => {
      vi.resetModules();
      vi.stubEnv('NX_MAVEN_DISABLE', 'true');
    });
    afterEach(() => {
      vi.unstubAllEnvs();
      vi.resetModules();
    });

    assertValidPluginManifest(__dirname, {
      '.': () => import('./src/index'),
    });

    it('should create nothing', async () => {
      const ranAnyway = () => {
        throw new Error('the real hook ran');
      };
      vi.doMock('./src/plugins/nodes', () => ({
        createNodes: ['**/*', ranAnyway],
      }));
      vi.doMock('./src/plugins/dependencies', () => ({
        createDependencies: ranAnyway,
      }));
      try {
        const plugin = await import('./src/index');

        expect(await plugin.createNodes[1](['file'], {}, {} as any)).toEqual(
          []
        );
        expect(await plugin.createDependencies({}, {} as any)).toEqual([]);
      } finally {
        vi.doUnmock('./src/plugins/nodes');
        vi.doUnmock('./src/plugins/dependencies');
      }
    });
  });
});
