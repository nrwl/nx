import { TempFs } from '../../internal-testing-utils/temp-fs';
import {
  retrieveProjectConfigurationPaths,
  retrieveProjectConfigurations,
  retrieveProjectConfigurationsWithAngularProjects,
  retrieveProjectConfigurationsWithoutPluginInference,
  clearProjectsWithoutPluginInferenceCache,
} from './retrieve-workspace-files';
import * as getPlugins from '../plugins/get-plugins';
import type { CreateNodesCallOptions } from '../plugins/loaded-nx-plugin';
import type { RecordedCreateNodesByPlugin } from './project-configuration-utils';
import { readNxJson } from '../../config/nx-json';
import { refreshWorkspaceContext } from '../../utils/workspace-context';
import { LoadedNxPlugin } from '../plugins/loaded-nx-plugin';
import { ProjectJsonProjectsPlugin } from '../../plugins/project-json/build-nodes/project-json';
import { dirname, join } from 'path';
import { readFile } from 'fs/promises';
import {
  CreateNodesContext,
  createNodesFromFiles,
  CreateNodesResultArray,
} from '../plugins';

describe('retrieve-workspace-files', () => {
  describe('retrieveProjectConfigurationPaths', () => {
    let fs: TempFs;
    beforeAll(() => {
      fs = new TempFs('retrieveProjectConfigurationPaths');
    });
    afterAll(() => {
      fs.cleanup();
    });

    it('should not find files that are listed by .nxignore', async () => {
      await fs.createFile('.nxignore', `not-projects`);
      await fs.createFile(
        'not-projects/project.json',
        JSON.stringify({
          name: 'not-project-1',
        })
      );
      await fs.createFile(
        'projects/project.json',
        JSON.stringify({
          name: 'project-1',
        })
      );

      const configPaths = await retrieveProjectConfigurationPaths(fs.tempDir, [
        {
          name: 'test',
          createNodes: [
            '{project.json,**/project.json}',
            async () => {
              return [];
            },
          ],
        },
      ]);

      expect(configPaths).not.toContain('not-projects/project.json');
      expect(configPaths).toContain('projects/project.json');
    });

    it("should apply each plugin's include patterns natively", async () => {
      // Own workspace: the shared one's file context predates these files.
      const scopedFs = new TempFs('retrieveProjectConfigurationPaths-scoped');
      await scopedFs.createFiles({
        'apps/api/package.json': '{}',
        'apps/api/src/main.ts': '',
        'apps/api/src/other.ts': '',
        'apps/web/src/main.ts': '',
        'libs/a/src/index.ts': '',
      });

      const configPaths = await retrieveProjectConfigurationPaths(
        scopedFs.tempDir,
        [
          {
            name: 'scoped',
            include: [
              'apps/api/{package.json,src/main.{ts,js}}',
              'libs/*/README.md',
            ],
            createNodes: ['{**/*.ts,**/package.json}', async () => []],
          },
          {
            name: 'negated',
            include: ['apps/*/src/main.ts', '!apps/api/**'],
            createNodes: ['**/main.ts', async () => []],
          },
          {
            name: 'broad',
            include: ['libs/**/*'],
            createNodes: ['**/index.ts', async () => []],
          },
          {
            name: 'excluded',
            exclude: ['apps/api/src/other.ts', 'apps/w{a..e}b/**'],
            createNodes: ['apps/**/*.!(json)', async () => []],
          },
        ]
      );

      expect(configPaths).toEqual([
        // scoped
        'apps/api/package.json',
        'apps/api/src/main.ts',
        // negated
        'apps/web/src/main.ts',
        // broad
        'libs/a/src/index.ts',
        // excluded
        'apps/api/src/main.ts',
      ]);
      scopedFs.cleanup();
    });
  });

  describe('retrieveProjectConfigurations', () => {
    let fs: TempFs;
    beforeAll(() => {
      fs = new TempFs('retrieveProjectConfigurations');
    });
    afterAll(() => {
      fs.cleanup();
    });

    it('should find project configurations based on plugin globs', async () => {
      await fs.createFile(
        'project1/project.json',
        JSON.stringify({
          name: 'project1',
          root: 'project1',
        })
      );
      await fs.createFile(
        'project2/project.json',
        JSON.stringify({
          name: 'project2',
          root: 'project2',
        })
      );
      await fs.createFile(
        'project3/package.json',
        JSON.stringify({
          name: 'project3',
          root: 'project3',
        })
      );

      const mockPlugin = createTestPlugin('test-plugin', '**/project.json');
      const mockPlugin3 = createTestPlugin('test-plugin-3', '**/package.json');

      const result = await retrieveProjectConfigurations(
        { specifiedPlugins: [], defaultPlugins: [mockPlugin, mockPlugin3] },
        fs.tempDir,
        {}
      );

      expect(result.projects).toBeDefined();
      expect(Object.keys(result.projects)).toHaveLength(3);
      expect(result.projects['project1']).toBeDefined();
      expect(result.projects['project2']).toBeDefined();
      expect(result.projects['project3']).toBeDefined();
    });

    it('multiple plugins should not affect other plugins', async () => {
      await fs.createFile(
        'project1/project.json',
        JSON.stringify({
          name: 'project1',
          root: 'project1',
        })
      );
      await fs.createFile(
        'project2/project.json',
        JSON.stringify({
          name: 'project2',
          root: 'project2',
        })
      );

      const mockPlugin1 = createTestPlugin('test-plugin-1', '**/project.json');
      // this plugin would exclude all files, so it should not affect the first plugin's results
      const mockPlugin2 = createTestPlugin('test-plugin-2', '!**/*');

      const result = await retrieveProjectConfigurations(
        { specifiedPlugins: [], defaultPlugins: [mockPlugin1, mockPlugin2] },
        fs.tempDir,
        {}
      );

      expect(result.projects).toBeDefined();
      expect(Object.keys(result.projects)).toHaveLength(2);
      expect(result.projects['project1']).toBeDefined();
      expect(result.projects['project2']).toBeDefined();
    });
  });

  describe('retrieveProjectConfigurations with an unnamed project.json', () => {
    let fs: TempFs;
    beforeAll(() => {
      fs = new TempFs('retrieveProjectConfigurationsUnnamedProjectJson');
    });
    afterAll(() => {
      fs.cleanup();
    });

    it('should keep the name inferred by an earlier plugin', async () => {
      await fs.createFile(
        'libs/a/package.json',
        JSON.stringify({ name: '@scope/a' })
      );
      await fs.createFile('libs/a/project.json', JSON.stringify({}));

      const result = await retrieveProjectConfigurations(
        {
          specifiedPlugins: [],
          defaultPlugins: [
            createTestPlugin('test-package-json-plugin', '**/package.json'),
            new LoadedNxPlugin(
              ProjectJsonProjectsPlugin,
              'nx/core/project-json'
            ),
          ],
        },
        fs.tempDir,
        {}
      );

      expect(result.projects['libs/a'].name).toEqual('@scope/a');
    });
  });

  describe('retrieveProjectConfigurationsWithAngularProjects', () => {
    let fs: TempFs;
    let isolatePlugins: string | undefined;
    beforeAll(() => {
      // Keep workspaceRoot on this repo: default plugins read it, and with
      // @nx/angular resolvable here they would add angular.json themselves.
      fs = new TempFs(
        'retrieveProjectConfigurationsWithAngularProjects',
        false
      );
      isolatePlugins = process.env.NX_ISOLATE_PLUGINS;
      process.env.NX_ISOLATE_PLUGINS = 'false';
    });
    afterAll(() => {
      fs.cleanup();
      if (isolatePlugins === undefined) {
        delete process.env.NX_ISOLATE_PLUGINS;
      } else {
        process.env.NX_ISOLATE_PLUGINS = isolatePlugins;
      }
    });

    it('should include angular.json projects when nx.json has no plugins', async () => {
      await fs.createFile(
        'angular.json',
        JSON.stringify({
          version: 1,
          projects: {
            'my-app': { root: 'projects/my-app', architect: {} },
          },
        })
      );

      const result = await retrieveProjectConfigurationsWithAngularProjects(
        fs.tempDir,
        {}
      );

      expect(result.projects['projects/my-app']?.name).toEqual('my-app');
    });
  });

  describe('createNodes outside a graph build', () => {
    let fs: TempFs;
    beforeEach(async () => {
      fs = new TempFs('retrieve-workspace-files-outside-graph-build');
      await fs.createFile('libs/a/project.json', JSON.stringify({ name: 'a' }));
    });
    afterEach(() => {
      fs.cleanup();
      vi.restoreAllMocks();
      clearProjectsWithoutPluginInferenceCache();
    });

    function captureRecordedDefaultPlugins() {
      let recorded: RecordedCreateNodesByPlugin | undefined;
      vi.spyOn(
        getPlugins,
        'recordDefaultPluginsCreateNodes'
      ).mockImplementation((results) => {
        recorded = results;
      });
      return () => recorded;
    }

    it('leaves the session open for the rest of a graph build', async () => {
      const plugin = createTestPlugin('plugin', '**/project.json');
      const calls = recordCreateNodesOptions(plugin);

      await retrieveProjectConfigurations(
        { specifiedPlugins: [plugin], defaultPlugins: [] },
        fs.tempDir,
        {}
      );

      expect(calls[0]?.standalone).toBeFalsy();
    });

    it('runs createNodes standalone when only default plugins are read', async () => {
      const plugin = createTestPlugin('default-plugin', '**/project.json');
      const calls = recordCreateNodesOptions(plugin);
      vi.spyOn(getPlugins, 'getOnlyDefaultPlugins').mockResolvedValue([plugin]);
      captureRecordedDefaultPlugins();

      const projects =
        await retrieveProjectConfigurationsWithoutPluginInference(fs.tempDir);

      expect(projects['libs/a']?.name).toEqual('a');
      expect(calls.map((c) => c?.standalone)).toEqual([true]);
    });

    it('runs createNodes standalone when reading angular projects', async () => {
      const plugin = createTestPlugin('plugin', '**/project.json');
      const calls = recordCreateNodesOptions(plugin);
      vi.spyOn(getPlugins, 'getPluginsSeparated').mockResolvedValue({
        specifiedPlugins: [plugin],
        defaultPlugins: [],
      });

      await retrieveProjectConfigurationsWithAngularProjects(fs.tempDir, {});

      expect(calls.map((c) => c?.standalone)).toEqual([true]);
    });

    it('lets the graph build reuse the default plugins it ran', async () => {
      const runs: string[][] = [];
      const plugin = createTestPlugin(
        'default-plugin',
        '**/project.json',
        runs
      );
      vi.spyOn(getPlugins, 'getOnlyDefaultPlugins').mockResolvedValue([plugin]);
      const recorded = captureRecordedDefaultPlugins();
      await retrieveProjectConfigurationsWithoutPluginInference(fs.tempDir);

      const { projects } = await retrieveProjectConfigurations(
        {
          specifiedPlugins: [],
          defaultPlugins: [plugin],
          defaultPluginsCreateNodes: recorded(),
        },
        fs.tempDir,
        readNxJson(fs.tempDir)
      );

      expect(runs).toEqual([['libs/a/project.json']]);
      expect(projects['libs/a']?.name).toEqual('a');
    });

    it('runs a default plugin again when its files changed since', async () => {
      const runs: string[][] = [];
      const plugin = createTestPlugin(
        'default-plugin',
        '**/project.json',
        runs
      );
      vi.spyOn(getPlugins, 'getOnlyDefaultPlugins').mockResolvedValue([plugin]);
      const recorded = captureRecordedDefaultPlugins();
      await retrieveProjectConfigurationsWithoutPluginInference(fs.tempDir);
      await fs.createFile('libs/b/project.json', JSON.stringify({ name: 'b' }));
      refreshWorkspaceContext(fs.tempDir);

      const { projects } = await retrieveProjectConfigurations(
        {
          specifiedPlugins: [],
          defaultPlugins: [plugin],
          defaultPluginsCreateNodes: recorded(),
        },
        fs.tempDir,
        readNxJson(fs.tempDir)
      );

      expect(runs).toHaveLength(2);
      expect(projects['libs/b']?.name).toEqual('b');
    });

    it('runs a default plugin again when nx.json differs', async () => {
      const runs: string[][] = [];
      const plugin = createTestPlugin(
        'default-plugin',
        '**/project.json',
        runs
      );
      vi.spyOn(getPlugins, 'getOnlyDefaultPlugins').mockResolvedValue([plugin]);
      const recorded = captureRecordedDefaultPlugins();
      await retrieveProjectConfigurationsWithoutPluginInference(fs.tempDir);

      await retrieveProjectConfigurations(
        {
          specifiedPlugins: [],
          defaultPlugins: [plugin],
          defaultPluginsCreateNodes: recorded(),
        },
        fs.tempDir,
        {
          ...readNxJson(fs.tempDir),
          namedInputs: { default: ['{projectRoot}/**/*'] },
        }
      );

      expect(runs).toHaveLength(2);
    });
  });
});

function recordCreateNodesOptions(
  plugin: LoadedNxPlugin
): Array<CreateNodesCallOptions | undefined> {
  const calls: Array<CreateNodesCallOptions | undefined> = [];
  const createNodes = plugin.createNodes![1];
  plugin.createNodes![1] = (files, context, options) => {
    calls.push(options);
    return createNodes(files, context, options);
  };
  return calls;
}

function createTestPlugin(
  name: string,
  pattern: string,
  runs?: string[][]
): LoadedNxPlugin {
  return new LoadedNxPlugin(
    {
      name,
      createNodes: [
        pattern,
        async (
          projectFiles: readonly string[],
          _,
          context: CreateNodesContext
        ): Promise<CreateNodesResultArray> => {
          runs?.push([...projectFiles]);
          return await createNodesFromFiles(
            async (configFile, options, context) => {
              const fullPath = join(context.workspaceRoot, configFile);
              const project = JSON.parse(await readFile(fullPath, 'utf8'));
              return {
                projects: {
                  [project.name]: {
                    name: project.name,
                    root: dirname(configFile),
                  },
                },
              };
            },
            projectFiles,
            _,
            context
          );
        },
      ],
    },
    {
      plugin: name,
    }
  );
}
