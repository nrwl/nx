import type { ExecutorContext } from '../config/misc-interfaces';
import type { ProjectGraph } from '../config/project-graph';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ProjectConfiguration } from '../config/workspace-json-project-json';
import { createTreeWithEmptyWorkspace } from '../generators/testing-utils/create-tree-with-empty-workspace';
import { addProjectConfiguration } from '../generators/utils/project-configuration';
import {
  arrayBufferToString,
  createBuilderContext,
  restoreNxTokensInOptions,
  wrapAngularDevkitSchematic,
} from './ngcli-adapter';

vi.mock('../project-graph/project-graph', async () => ({
  ...(await vi.importActual('../project-graph/project-graph')),
  createProjectGraphAsync: () => ({
    nodes: {},
    externalNodes: {},
  }),
}));

describe('ngcli-adapter', () => {
  describe('validateOptions', () => {
    let root: string;

    beforeEach(() => {
      root = mkdtempSync(join(tmpdir(), 'nx-angular-options-'));
      writeFileSync(join(root, 'nx.json'), '{}');
    });

    afterEach(() => {
      rmSync(root, { recursive: true, force: true });
    });

    async function createDevServerContext() {
      const project: ProjectConfiguration = {
        name: 'app',
        root: 'apps/app',
        targets: {
          serve: { executor: '@nx/angular:dev-server' },
        },
      };
      const projectGraph: ProjectGraph = {
        nodes: { app: { name: 'app', type: 'app', data: project } },
        dependencies: { app: [] },
      };
      return createBuilderContext(
        {
          builderName: '@nx/angular:dev-server',
          description: '',
          optionSchema: {},
        },
        {
          root,
          projectName: 'app',
          targetName: 'serve',
          projectGraph,
          projectsConfigurations: { version: 2, projects: { app: project } },
          nxJsonConfiguration: {},
          cwd: root,
          isVerbose: false,
        } satisfies ExecutorContext
      );
    }

    it.each([
      '@angular/build:application',
      '@angular-devkit/build-angular:application',
      '@nx/angular:application',
    ])(
      'should preserve omitted conditions when a dev server validates %s',
      async (builderName) => {
        const context = await createDevServerContext();
        const options = await context.validateOptions(
          {
            browser: 'src/main.ts',
            tsConfig: 'tsconfig.app.json',
            outputPath: 'dist',
          },
          builderName
        );

        expect(options.conditions).toBeUndefined();
      }
    );

    it.each([{ conditions: [] }, { conditions: ['custom'] }])(
      'should preserve explicit conditions $conditions',
      async ({ conditions }) => {
        const context = await createDevServerContext();
        const options = await context.validateOptions(
          {
            browser: 'src/main.ts',
            tsConfig: 'tsconfig.app.json',
            outputPath: 'dist',
            conditions,
          },
          '@angular-devkit/build-angular:application'
        );

        expect(options.conditions).toEqual(conditions);
      }
    );

    it('should keep legacy array defaults for a webpack build', async () => {
      const context = await createDevServerContext();
      const options = await context.validateOptions(
        {
          main: 'src/main.ts',
          index: 'src/index.html',
          tsConfig: 'tsconfig.app.json',
          outputPath: 'dist',
        },
        '@angular-devkit/build-angular:browser'
      );

      expect(options.assets).toEqual([]);
      expect(options.styles).toEqual([]);
      expect(options.scripts).toEqual([]);
    });
  });

  it('arrayBufferToString should support large buffers', () => {
    const largeString = 'a'.repeat(1000000);

    const result = arrayBufferToString(Buffer.from(largeString));

    expect(result).toBe(largeString);
  });

  it('should correctly wrapAngularDevkitSchematics', async () => {
    // ARRANGE
    const tree = createTreeWithEmptyWorkspace();

    addProjectConfiguration(tree, 'test', { root: '', sourceRoot: 'src' });

    const wrappedSchematic = wrapAngularDevkitSchematic(
      '@schematics/angular',
      'class'
    );

    // ACT
    await wrappedSchematic(tree, { name: 'test', project: 'test' });

    // ASSERT
    expect(tree.exists('src/lib/test.ts')).toBeTruthy();
  });

  describe('restoreNxTokensInOptions', () => {
    const project: ProjectConfiguration = {
      name: 'lib1',
      root: 'libs/lib1',
      targets: {},
    };

    it('should restore {projectRoot} if the new value matches the resolved previous value', () => {
      const previousValue = { outputPath: '{projectRoot}/dist' }; // libs/lib1/dist
      const newValue = { outputPath: 'libs/lib1/dist' };

      expect(
        restoreNxTokensInOptions(newValue, previousValue, project)
      ).toEqual(previousValue);
    });

    it('should restore {projectRoot} if the new value is different but starts with the project root', () => {
      const previousValue = { outputPath: '{projectRoot}/dist' }; // libs/lib1/dist
      const newValue = { outputPath: 'libs/lib1/dist/app' };

      expect(
        restoreNxTokensInOptions(newValue, previousValue, project)
      ).toEqual({ outputPath: '{projectRoot}/dist/app' });
    });

    it('should not restore {projectRoot} if the new value is different and does not start with the project root', () => {
      const previousValue = { outputPath: '{projectRoot}/dist' }; // libs/lib1/dist
      const newValue = { outputPath: 'dist/libs/lib1' };

      expect(
        restoreNxTokensInOptions(newValue, previousValue, project)
      ).toEqual(newValue);
    });

    it('should restore {workspaceRoot} if the new value matches the resolved previous value', () => {
      const previousValue = { config: '{workspaceRoot}/global.json' }; // global.json
      const newValue = { config: 'global.json' };

      expect(
        restoreNxTokensInOptions(newValue, previousValue, project)
      ).toEqual(previousValue);
    });

    it('should restore {projectName} if the new value matches the resolved previous value', () => {
      const previousValue = { folder: '{projectName}/src' }; // lib1/src
      const newValue = { folder: 'lib1/src' };

      expect(
        restoreNxTokensInOptions(newValue, previousValue, project)
      ).toEqual(previousValue);
    });

    it('should handle nested objects', () => {
      const previousValue = { a: { b: '{projectRoot}/foo' } }; // libs/lib1/foo
      const newValue = { a: { b: 'libs/lib1/foo' } };

      expect(
        restoreNxTokensInOptions(newValue, previousValue, project)
      ).toEqual(previousValue);
    });

    it('should handle arrays of objects', () => {
      const previousValue = {
        arr: [{ path: '{projectRoot}/foo' }, { path: '{projectRoot}/bar' }], // libs/lib1/foo, libs/lib1/bar
      };
      const newValue = {
        arr: [{ path: 'libs/lib1/foo' }, { path: 'libs/lib1/bar' }],
      };

      expect(
        restoreNxTokensInOptions(newValue, previousValue, project)
      ).toEqual(previousValue);
    });

    it('should prefix new value with {workspaceRoot}/ if previous started with {workspaceRoot}/ and value changed', () => {
      const prev = { config: '{workspaceRoot}/global.json' };
      const next = { config: 'changed.json' };
      expect(restoreNxTokensInOptions(next, prev, project)).toEqual({
        config: '{workspaceRoot}/changed.json',
      });
    });

    it('should not double slash when new value starts with a slash and previous started with {workspaceRoot}/', () => {
      const prev = { config: '{workspaceRoot}/global.json' };
      const next = { config: '/changed.json' };
      expect(restoreNxTokensInOptions(next, prev, project)).toEqual({
        config: '{workspaceRoot}/changed.json',
      });
    });
  });
});
