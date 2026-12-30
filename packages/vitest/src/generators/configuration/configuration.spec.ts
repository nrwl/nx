import {
  addProjectConfiguration,
  logger,
  readJson,
  type ProjectGraph,
  type Tree,
  updateJson,
  writeJson,
} from '@nx/devkit';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';

import { configurationGenerator } from './configuration';
import { vitestCoverageV8Version, vitestVersion } from '../../utils/versions';

let projectGraph: ProjectGraph;
vi.mock('@nx/devkit', async () => ({
  ...(await vi.importActual<any>('@nx/devkit')),
  createProjectGraphAsync: vi.fn().mockImplementation(async () => {
    return projectGraph;
  }),
}));

describe('@nx/vitest:configuration', () => {
  let tree: Tree;

  beforeEach(() => {
    projectGraph = { nodes: {}, dependencies: {} };
    tree = createTreeWithEmptyWorkspace();
    addProjectConfiguration(tree, 'mylib', {
      root: 'libs/mylib',
      projectType: 'library',
      sourceRoot: 'libs/mylib/src',
      targets: {},
    });
    writeJson(tree, 'libs/mylib/tsconfig.json', {});
  });

  function setVitestVersion(version: string): void {
    updateJson(tree, 'package.json', (json) => {
      json.devDependencies ??= {};
      json.devDependencies.vitest = version;
      return json;
    });
  }

  it.each([
    { packageName: 'react', expectsReact: true },
    { packageName: 'react-dom', expectsReact: false },
  ])(
    'should add React SWC only for a React package dependency ($packageName)',
    async ({ packageName, expectsReact }) => {
      const target = `npm:${packageName}@18.3.1`;
      projectGraph.externalNodes = {
        [target]: {
          name: target,
          type: 'npm',
          data: { packageName, version: '18.3.1' },
        },
      };
      projectGraph.dependencies.mylib = [
        { source: 'mylib', target, type: 'static' },
      ];

      expect(
        readJson(tree, 'package.json').devDependencies?.[
          '@vitejs/plugin-react-swc'
        ]
      ).toBeUndefined();

      await configurationGenerator(tree, {
        project: 'mylib',
        compiler: 'swc',
        skipFormat: true,
      });

      const config =
        tree.read('libs/mylib/vite.config.mts', 'utf-8') ??
        tree.read('libs/mylib/vitest.config.mts', 'utf-8');
      expect(
        config.includes("import react from '@vitejs/plugin-react-swc'")
      ).toBe(expectsReact);
      expect(config.includes('react()')).toBe(expectsReact);
      expect(
        readJson(tree, 'package.json').devDependencies?.[
          '@vitejs/plugin-react-swc'
        ]
      ).toEqual(expectsReact ? expect.any(String) : undefined);
    }
  );

  // These go through the real generator flow rather than versions() directly.
  describe('dependency selection', () => {
    it('should install vitest 5 and matching companions in a fresh workspace', async () => {
      await configurationGenerator(tree, {
        project: 'mylib',
        uiFramework: 'none',
        coverageProvider: 'v8',
        skipFormat: true,
      });

      const { devDependencies } = readJson(tree, 'package.json');
      expect(devDependencies.vitest).toBe(vitestVersion);
      expect(devDependencies['@vitest/coverage-v8']).toBe(
        vitestCoverageV8Version
      );
    });

    it('should hold vitest, coverage and ui at 4 together for angular', async () => {
      updateJson(tree, 'package.json', (json) => {
        json.devDependencies['@angular/build'] = '~21.2.0';
        return json;
      });

      await configurationGenerator(tree, {
        project: 'mylib',
        uiFramework: 'angular',
        coverageProvider: 'v8',
        skipFormat: true,
      });

      const { devDependencies } = readJson(tree, 'package.json');
      expect(devDependencies['@analogjs/vitest-angular']).toBeDefined();
      expect(devDependencies.vitest).toBe('^4.0.0');
      expect(devDependencies['@vitest/coverage-v8']).toBe('^4.0.0');
      expect(devDependencies['@vitest/ui']).toBe('^4.0.0');
    });

    it.each(['@analogjs/vitest-angular', '@analogjs/vite-plugin-angular'])(
      'keeps the Angular test plugins aligned when only %s is on Analog 3',
      async (installed) => {
        const version = '3.0.0-beta.44';
        updateJson(tree, 'package.json', (json) => {
          json.devDependencies[installed] = version;
          return json;
        });
        await configurationGenerator(tree, {
          project: 'mylib',
          uiFramework: 'angular',
          skipFormat: true,
        });
        const { devDependencies } = readJson(tree, 'package.json');
        expect(devDependencies['@analogjs/vitest-angular']).toBe(version);
        expect(devDependencies['@analogjs/vite-plugin-angular']).toBe(version);
      }
    );

    it('should not resolve vitest versions when skipping package.json', async () => {
      setVitestVersion('~5.0.1');
      updateJson(tree, 'package.json', (json) => {
        json.devDependencies['@angular/build'] = '~22.1.0';
        return json;
      });

      await expect(
        configurationGenerator(tree, {
          project: 'mylib',
          uiFramework: 'none',
          coverageProvider: 'v8',
          skipPackageJson: true,
          skipFormat: true,
        })
      ).resolves.not.toThrow();
      expect(tree.exists('libs/mylib/vitest.config.mts')).toBe(true);
    });

    it('should keep vitest 5 when the angular packages peer it', async () => {
      setVitestVersion('~5.0.1');
      updateJson(tree, 'package.json', (json) => {
        json.devDependencies['@angular/build'] = '~22.2.2';
        json.devDependencies['@analogjs/vitest-angular'] = '~2.8.0';
        return json;
      });

      await configurationGenerator(tree, {
        project: 'mylib',
        uiFramework: 'none',
        coverageProvider: 'v8',
        skipFormat: true,
      });

      const { devDependencies } = readJson(tree, 'package.json');
      expect(devDependencies.vitest).toBe('~5.0.1');
      expect(devDependencies['@vitest/coverage-v8']).toBe(
        vitestCoverageV8Version
      );
    });
  });

  it('should inline the projects into a root vitest.config.mts for vitest 4', async () => {
    setVitestVersion('~4.1.0');

    await configurationGenerator(tree, {
      project: 'mylib',
      uiFramework: 'none',
      coverageProvider: 'v8',
      skipViteConfig: true,
      skipPackageJson: true,
      skipFormat: true,
    });

    expect(tree.exists('vitest.workspace.mts')).toBe(false);
    expect(tree.exists('vitest.config.mts')).toBe(true);
    expect(tree.read('vitest.config.mts', 'utf-8')).toMatchInlineSnapshot(`
      "import { defineConfig } from 'vitest/config';

      export default defineConfig({
        test: {
          projects: ['**/vite.config.{mjs,js,ts,mts}', '**/vitest.config.{mjs,js,ts,mts}', '!vitest.config.{mjs,js,ts,mts}', '!vite.config.{mjs,js,ts,mts}'],
        },
      });
      "
    `);
  });

  it.each([[undefined], [true]])(
    'should emit passWithNoTests in the project config only when requested (%s)',
    async (passWithNoTests) => {
      setVitestVersion('~4.1.0');

      await configurationGenerator(tree, {
        project: 'mylib',
        uiFramework: 'none',
        coverageProvider: 'v8',
        passWithNoTests,
        skipPackageJson: true,
        skipFormat: true,
      });

      const config = tree.read('libs/mylib/vitest.config.mts', 'utf-8');
      if (passWithNoTests) {
        expect(config).toContain('passWithNoTests: true');
      } else {
        expect(config).not.toContain('passWithNoTests');
      }
    }
  );

  it('should add passWithNoTests to a pre-existing vite config', async () => {
    setVitestVersion('~4.1.0');
    tree.write(
      'libs/mylib/vite.config.mts',
      `import { defineConfig } from 'vite';

export default defineConfig({
  test: {
    globals: true,
  },
});
`
    );

    await configurationGenerator(tree, {
      project: 'mylib',
      uiFramework: 'none',
      coverageProvider: 'v8',
      passWithNoTests: true,
      skipPackageJson: true,
      skipFormat: true,
    });

    expect(tree.read('libs/mylib/vite.config.mts', 'utf-8')).toContain(
      `'passWithNoTests': true`
    );
  });

  it('should create a root vitest.workspace.mts for vitest 3', async () => {
    setVitestVersion('^3.0.0');

    await configurationGenerator(tree, {
      project: 'mylib',
      uiFramework: 'none',
      coverageProvider: 'v8',
      skipViteConfig: true,
      skipPackageJson: true,
      skipFormat: true,
    });

    expect(tree.exists('vitest.config.mts')).toBe(false);
    expect(tree.read('vitest.workspace.mts', 'utf-8')).toMatchInlineSnapshot(
      `"export default ['**/vite.config.{mjs,js,ts,mts}', '**/vitest.config.{mjs,js,ts,mts}'];"`
    );
  });

  it('should not overwrite an existing root config on repeat generation', async () => {
    setVitestVersion('~4.1.0');
    tree.write('vitest.config.ts', '// user root config');

    await configurationGenerator(tree, {
      project: 'mylib',
      uiFramework: 'none',
      coverageProvider: 'v8',
      skipViteConfig: true,
      skipPackageJson: true,
      skipFormat: true,
    });

    expect(tree.read('vitest.config.ts', 'utf-8')).toBe('// user root config');
  });

  it('should warn without overwriting when a root vitest.config.ts does not aggregate projects', async () => {
    setVitestVersion('~4.1.0');
    const rootConfig = `import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: { globals: true },
});
`;
    tree.write('vitest.config.ts', rootConfig);
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});

    await configurationGenerator(tree, {
      project: 'mylib',
      uiFramework: 'none',
      coverageProvider: 'v8',
      skipViteConfig: true,
      skipPackageJson: true,
      skipFormat: true,
    });

    expect(tree.read('vitest.config.ts', 'utf-8')).toBe(rootConfig);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('test.projects')
    );

    warnSpy.mockRestore();
  });

  it('should warn when a root vitest.config.ts shape cannot be analyzed', async () => {
    setVitestVersion('~4.1.0');
    const rootConfig = `import { defineConfig } from 'vitest/config';

export default defineConfig(() => ({ test: { globals: true } }));
`;
    tree.write('vitest.config.ts', rootConfig);
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});

    await configurationGenerator(tree, {
      project: 'mylib',
      uiFramework: 'none',
      coverageProvider: 'v8',
      skipViteConfig: true,
      skipPackageJson: true,
      skipFormat: true,
    });

    // A function config can't be read statically, so we can't confirm it
    // aggregates; warn instead of leaving the project silently undiscovered.
    expect(tree.read('vitest.config.ts', 'utf-8')).toBe(rootConfig);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("test setup couldn't be")
    );

    warnSpy.mockRestore();
  });

  it('should not overwrite a root vitest.config.ts that already aggregates projects', async () => {
    setVitestVersion('~4.1.0');
    const rootConfig = `import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: { projects: ['packages/*'] },
});
`;
    tree.write('vitest.config.ts', rootConfig);
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});

    await configurationGenerator(tree, {
      project: 'mylib',
      uiFramework: 'none',
      coverageProvider: 'v8',
      skipViteConfig: true,
      skipPackageJson: true,
      skipFormat: true,
    });

    // The root vitest.config.ts already aggregates via test.projects; leave it
    // untouched and don't warn.
    expect(tree.read('vitest.config.ts', 'utf-8')).toBe(rootConfig);
    expect(warnSpy).not.toHaveBeenCalledWith(
      expect.stringContaining('test.projects')
    );

    warnSpy.mockRestore();
  });

  it('should skip and warn when a plain root vite.config.ts exists', async () => {
    setVitestVersion('~4.1.0');
    const viteConfig = `import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [],
});
`;
    tree.write('vite.config.ts', viteConfig);
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});

    await configurationGenerator(tree, {
      project: 'mylib',
      uiFramework: 'none',
      coverageProvider: 'v8',
      skipViteConfig: true,
      skipPackageJson: true,
      skipFormat: true,
    });

    // A generated vitest.config.ts would win resolution and shadow the root vite
    // config, dropping its settings (aliases, plugins) from vitest runs. Leave
    // it in place and warn that the project's own config won't apply.
    expect(tree.exists('vitest.config.mts')).toBe(false);
    expect(tree.read('vite.config.ts', 'utf-8')).toBe(viteConfig);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('setupFiles'));

    warnSpy.mockRestore();
  });

  it('should not create a root vitest.config.ts when the root vite.config.ts already aggregates projects', async () => {
    setVitestVersion('~4.1.0');
    const viteConfig = `import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: { projects: ['packages/*'] },
});
`;
    tree.write('vite.config.ts', viteConfig);
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});

    await configurationGenerator(tree, {
      project: 'mylib',
      uiFramework: 'none',
      coverageProvider: 'v8',
      skipViteConfig: true,
      skipPackageJson: true,
      skipFormat: true,
    });

    // The vite config already aggregates via test.projects; a generated
    // vitest.config.ts would shadow it, so nothing is written and no vite-config
    // warning is emitted.
    expect(tree.exists('vitest.config.mts')).toBe(false);
    expect(tree.read('vite.config.ts', 'utf-8')).toBe(viteConfig);
    expect(warnSpy).not.toHaveBeenCalledWith(
      expect.stringContaining('test.projects')
    );

    warnSpy.mockRestore();
  });

  it('should not create a competing aggregator when the root vite.config.ts is a function config', async () => {
    setVitestVersion('~4.1.0');
    tree.write(
      'vite.config.ts',
      `import { defineConfig } from 'vite';

export default defineConfig(() => ({ plugins: [] }));
`
    );
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});

    await configurationGenerator(tree, {
      project: 'mylib',
      uiFramework: 'none',
      coverageProvider: 'v8',
      skipViteConfig: true,
      skipPackageJson: true,
      skipFormat: true,
    });

    // A function config can't be read statically, so we can't rule out that it
    // aggregates; stay conservative and warn instead of shadowing it.
    expect(tree.exists('vitest.config.mts')).toBe(false);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('test.projects')
    );

    warnSpy.mockRestore();
  });

  it('should not create a root vitest.config.ts when a root vitest.workspace.ts already exists', async () => {
    setVitestVersion('~4.1.0');
    tree.write('vitest.workspace.ts', '// existing workspace file');

    await configurationGenerator(tree, {
      project: 'mylib',
      uiFramework: 'none',
      coverageProvider: 'v8',
      skipViteConfig: true,
      skipPackageJson: true,
      skipFormat: true,
    });

    expect(tree.exists('vitest.config.mts')).toBe(false);
    expect(tree.read('vitest.workspace.ts', 'utf-8')).toBe(
      '// existing workspace file'
    );
  });

  it('should default to the root vitest.config.mts shape when the vitest version cannot be detected', async () => {
    // No vitest in package.json, so the version is undetectable; new installs
    // resolve to vitest 4, so the root config uses the inlined projects shape.
    await configurationGenerator(tree, {
      project: 'mylib',
      uiFramework: 'none',
      coverageProvider: 'v8',
      skipViteConfig: true,
      skipPackageJson: true,
      skipFormat: true,
    });

    expect(tree.exists('vitest.workspace.mts')).toBe(false);
    expect(tree.exists('vitest.config.mts')).toBe(true);
  });
});
