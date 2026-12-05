import { symlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ProjectGraphProjectNode } from '../../../../config/project-graph';
import { TempFs } from '../../../../internal-testing-utils/temp-fs';
import { withEnvironmentVariables } from '../../../../internal-testing-utils/with-environment';

// The repo's `typescript` is TS 6, and 7.1 is aliased
const typescriptInstalls = {
  classic: dirname(require.resolve('typescript/package.json')),
  api: dirname(require.resolve('@typescript/native/package.json')),
};

describe('TargetProjectLocator TypeScript resolution', () => {
  let tempFs: TempFs;

  beforeEach(() => {
    tempFs = new TempFs('target-project-locator-typescript', false);
  });

  afterEach(() => {
    tempFs.cleanup();
  });

  // The TypeScript resolver keeps the first tsconfig it reads for the module
  // registry's lifetime, so each test loads the locator into a new registry
  async function createLocator(
    backend: keyof typeof typescriptInstalls,
    projectRoots: Record<string, string>
  ) {
    tempFs.createDirSync('node_modules');
    symlinkSync(
      typescriptInstalls[backend],
      join(tempFs.tempDir, 'node_modules/typescript'),
      'dir'
    );
    return withEnvironmentVariables(
      { NX_WORKSPACE_ROOT_PATH: tempFs.tempDir },
      async () => {
        vi.resetModules();
        const { TargetProjectLocator } =
          await import('nx/src/plugins/js/project-graph/build-dependencies/target-project-locator');
        const nodes: Record<string, ProjectGraphProjectNode> = {};
        for (const [name, root] of Object.entries(projectRoots)) {
          nodes[name] = { name, type: 'lib', data: { root } };
        }
        return new TargetProjectLocator(nodes, {}, new Map());
      }
    );
  }

  it.each(['classic', 'api'] as const)(
    'should not reuse a resolution across directories that resolve the import differently with the %s TypeScript backend',
    async (backend) => {
      tempFs.createFilesSync({
        'package.json': JSON.stringify({ imports: { '#dep': 'dep-two' } }),
        'tsconfig.base.json': JSON.stringify({
          compilerOptions: { module: 'esnext', moduleResolution: 'bundler' },
        }),
        'libs/dep-one/index.ts': '',
        'libs/dep-two/index.ts': '',
        'libs/proj/package.json': JSON.stringify({
          imports: { '#dep': 'dep-one' },
        }),
        'libs/proj/nested/package.json': JSON.stringify({
          imports: { '#dep': 'dep-two' },
        }),
        'libs/proj/dep-one/index.ts': '',
      });
      tempFs.createSymlinkSync('libs/dep-one', 'node_modules/dep-one', 'dir');
      tempFs.createSymlinkSync('libs/dep-two', 'node_modules/dep-two', 'dir');
      tempFs.createSymlinkSync(
        'libs/dep-one',
        'node_modules/shared-dep',
        'dir'
      );
      tempFs.createSymlinkSync(
        'libs/dep-two',
        'libs/proj/sub/node_modules/shared-dep',
        'dir'
      );
      const locator = await createLocator(backend, {
        proj: 'libs/proj',
        'dep-one': 'libs/dep-one',
        'dep-two': 'libs/dep-two',
      });
      // TypeScript 6 reads a backslash as a separator. The 7.1 backend gets
      // Node's dirname, which reads it as one only on Windows
      const backslashImporterTarget =
        backend === 'api' && process.platform !== 'win32'
          ? 'dep-one'
          : 'dep-two';

      expect(
        locator.findProjectFromImport('shared-dep', 'libs/proj/a.ts')
      ).toBe('dep-one');
      expect(
        locator.findProjectFromImport('shared-dep', 'libs/proj/sub/b.ts')
      ).toBe('dep-two');
      expect(locator.findProjectFromImport('#dep', 'libs/proj/a.ts')).toBe(
        'dep-one'
      );
      expect(
        locator.findProjectFromImport(
          '#dep',
          join(tempFs.tempDir, 'libs/proj') + '/../x.ts'
        )
      ).toBe('dep-two');
      expect(
        locator.findProjectFromImport('#dep', 'libs/proj/nested\\d.ts')
      ).toBe(backslashImporterTarget);
      expect(
        locator.findProjectFromImport('#dep', 'libs/proj/nested/c.ts')
      ).toBe('dep-two');
      expect(
        locator.findProjectFromImport('..\\dep-one', 'libs/proj/a.ts')
      ).toBe('dep-one');
      expect(
        locator.findProjectFromImport('..\\dep-one', 'libs/proj/d/e.ts')
      ).toBe('proj');
    }
  );

  it('should not reuse a resolution across directories with classic module resolution', async () => {
    tempFs.createFilesSync({
      'package.json': '{}',
      'tsconfig.base.json': JSON.stringify({
        compilerOptions: { moduleResolution: 'classic' },
      }),
      'shared.ts': '',
      'libs/proj/d/shared.ts': '',
    });
    const locator = await createLocator('classic', {
      root: '.',
      proj: 'libs/proj',
    });

    expect(locator.findProjectFromImport('shared', 'libs/proj/a.ts')).toBe(
      'root'
    );
    expect(locator.findProjectFromImport('shared', 'libs/proj/d/b.ts')).toBe(
      'proj'
    );
  });
});
