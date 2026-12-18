import { symlinkSync } from 'node:fs';
import { join } from 'node:path';
import type { ProjectConfiguration } from '../../config/workspace-json-project-json';
import { TempFs } from '../../internal-testing-utils/temp-fs';
import { resolveNxPluginFromProjects } from './resolve-plugin';

describe('resolveNxPluginFromProjects', () => {
  let fs: TempFs;

  beforeEach(() => {
    fs = new TempFs('resolve-local-plugins');
    fs.createFilesSync({
      'package.json': '{}',
      'tsconfig.base.json': JSON.stringify({
        compilerOptions: { customConditions: ['@proj/source'] },
      }),
    });
    fs.createDirSync('node_modules/@proj');
  });

  afterEach(() => fs.cleanup());

  function addPlugin(name: string): Record<string, ProjectConfiguration> {
    const packageExports = {
      './plugin': {
        '@proj/source': './src/plugin.ts',
        default: './dist/plugin.js',
      },
    };
    const packageName = `@proj/${name}`;
    const root = `packages/${name}`;
    fs.createFilesSync({
      [`${root}/package.json`]: JSON.stringify({
        name: packageName,
        exports: packageExports,
      }),
      [`${root}/src/plugin.ts`]: '',
    });
    symlinkSync(
      join(fs.tempDir, root),
      join(fs.tempDir, 'node_modules', packageName),
      'junction'
    );
    return {
      [name]: {
        name,
        root,
        metadata: {
          js: {
            packageName,
            packageExports,
            isInPackageManagerWorkspaces: true,
          },
        },
      },
    };
  }

  const resolve = (
    name: string,
    projects: Record<string, ProjectConfiguration>
  ) =>
    resolveNxPluginFromProjects(
      `@proj/${name}/plugin`,
      fs.tempDir,
      [fs.tempDir],
      projects
    ).pluginPath;

  it('finds a local plugin added after another was resolved', () => {
    const first = addPlugin('first');
    expect(resolve('first', first)).toBe(
      join(fs.tempDir, 'packages/first/src/plugin.ts')
    );

    const both = { ...first, ...addPlugin('second') };
    expect(resolve('second', both)).toBe(
      join(fs.tempDir, 'packages/second/src/plugin.ts')
    );
  });
});
