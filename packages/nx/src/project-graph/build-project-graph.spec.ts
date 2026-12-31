import { delimiter } from 'node:path';
import type { FileMap, ProjectGraph } from '../config/project-graph';
import type { ProjectConfiguration } from '../config/workspace-json-project-json';
import { TempFs } from '../internal-testing-utils/temp-fs';
import type { NxWorkspaceFilesExternals } from '../native';
import { buildExplicitDependencies } from '../plugins/js/project-graph/build-dependencies/build-dependencies';
import {
  buildProjectGraphUsingProjectFileMap,
  getFileMap,
  hydrateFileMap,
} from './build-project-graph';
import type { FileMapCache } from './nx-deps-cache';
import type { NxPlugin } from './plugins';
import { LoadedNxPlugin } from './plugins/loaded-nx-plugin';

describe('hydrateFileMap', () => {
  const fileMap = {
    projectFileMap: { app: [{ file: 'app/index.ts', hash: 'h1' }] },
    nonProjectFiles: [{ file: 'package.json', hash: 'h2' }],
  };
  // Sentinel stands in for a napi External — only its identity is asserted.
  const rustReferences = {
    __sentinel: 'externals',
  } as unknown as NxWorkspaceFilesExternals;

  it('stores rustReferences from the new 2-arg form', () => {
    hydrateFileMap(fileMap, rustReferences);
    expect(getFileMap().rustReferences).toBe(rustReferences);
  });

  it('survives legacy 3-arg form from cached nx-cloud workers', () => {
    const legacyAllWorkspaceFiles = [
      { file: 'app/index.ts', hash: 'h1' },
      { file: 'package.json', hash: 'h2' },
    ];
    (hydrateFileMap as any)(fileMap, legacyAllWorkspaceFiles, rustReferences);
    expect(getFileMap().rustReferences).toBe(rustReferences);
  });

  it('exposes allWorkspaceFiles on getFileMap so legacy destructuring callers see []', () => {
    hydrateFileMap(fileMap, rustReferences);
    expect((getFileMap() as any).allWorkspaceFiles).toEqual([]);
  });
});

describe('buildProjectGraphUsingProjectFileMap', () => {
  it('gives a plugin the same files however late it reads them', async () => {
    const projects: Record<string, ProjectConfiguration> = {
      a: { name: 'a', root: 'a' },
      b: { name: 'b', root: 'b' },
    };
    let seen: unknown;
    const plugins = [
      new LoadedNxPlugin(
        {
          name: 'fast',
          createDependencies: () => [
            { source: 'a', target: 'b', type: 'static', sourceFile: 'a/x.ts' },
          ],
        },
        'fast'
      ),
      new LoadedNxPlugin(
        {
          name: 'slow',
          createDependencies: async (_, { fileMap }) => {
            await new Promise((resolve) => setTimeout(resolve, 20));
            seen = structuredClone(fileMap.projectFileMap);
            return [];
          },
        },
        'slow'
      ),
    ];

    const { projectGraph } = await buildProjectGraphUsingProjectFileMap(
      projects,
      {},
      {
        nonProjectFiles: [],
        projectFileMap: { a: [{ file: 'a/x.ts', hash: 'x' }], b: [] },
      },
      {} as NxWorkspaceFilesExternals,
      null,
      plugins,
      {}
    );

    expect(seen).toEqual({ a: [{ file: 'a/x.ts', hash: 'x' }], b: [] });
    expect(projectGraph.dependencies.a).toEqual([
      { source: 'a', target: 'b', type: 'static' },
    ]);
  });

  it('recomputes cached dependencies when a catalog value changes', async () => {
    const tempFs = new TempFs('build-project-graph-catalogs');
    try {
      await tempFs.createFiles({
        'nx.json': '{}',
        'package.json': JSON.stringify({ name: 'root' }),
        'pnpm-lock.yaml': '',
        'pnpm-workspace.yaml': "catalog:\n  '@org/lib-a': ^1.0.0\n",
        'libs/lib-a/package.json': JSON.stringify({
          name: '@org/lib-a',
          version: '1.0.0',
        }),
        'libs/lib-b/package.json': JSON.stringify({
          name: '@org/lib-b',
          dependencies: { '@org/lib-a': 'catalog:' },
        }),
      });
      const projectRootMap: Record<string, ProjectConfiguration> = {};
      for (const name of ['lib-a', 'lib-b']) {
        projectRootMap[`libs/${name}`] = {
          name,
          root: `libs/${name}`,
          metadata: {
            js: { packageName: `@org/${name}`, packageVersion: '1.0.0' },
          },
        };
      }
      const packageJsonDependencies = new LoadedNxPlugin(
        {
          name: 'package-json-dependencies',
          createDependencies: (_, ctx) =>
            buildExplicitDependencies({ analyzeSourceFiles: false }, ctx),
        },
        'package-json-dependencies'
      );
      const build = (fileMapCache: FileMapCache | null) =>
        buildProjectGraphUsingProjectFileMap(
          projectRootMap,
          {},
          {
            nonProjectFiles: [],
            projectFileMap: {
              'lib-a': [{ file: 'libs/lib-a/package.json', hash: 'lib-a' }],
              'lib-b': [{ file: 'libs/lib-b/package.json', hash: 'lib-b' }],
            },
          },
          {} as NxWorkspaceFilesExternals,
          fileMapCache,
          [packageJsonDependencies],
          {}
        );

      const first = await build(null);
      expect(first.projectGraph.dependencies['lib-b']).toEqual([
        { source: 'lib-b', target: 'lib-a', type: 'static' },
      ]);

      // Same size as the original, so only the file contents tell them apart
      tempFs.createFileSync(
        'pnpm-workspace.yaml',
        "catalog:\n  '@org/lib-a': ^2.0.0\n"
      );

      const second = await build(first.projectFileMapCache);
      expect(second.projectGraph.dependencies['lib-b']).toEqual([]);
    } finally {
      tempFs.cleanup();
    }
  });

  describe('when nothing changed since the last build', () => {
    const projects = (): Record<string, ProjectConfiguration> => ({
      a: { name: 'a', root: 'a' },
      b: { name: 'b', root: 'b' },
      c: { name: 'c', root: 'c' },
    });
    const files = () => ({
      nonProjectFiles: [{ file: 'README.md', hash: 'r' }],
      projectFileMap: {
        a: [
          { file: 'a/x.ts', hash: 'x' },
          { file: 'a/y.ts', hash: 'y' },
        ],
        b: [{ file: 'b/z.ts', hash: 'z' }],
        c: [],
      },
    });
    const createDependencies = vi.fn(() => [
      {
        source: 'a',
        target: 'b',
        type: 'static' as const,
        sourceFile: 'a/x.ts',
      },
      { source: 'b', target: 'c', type: 'implicit' as const },
    ]);
    const createPlugin = (hooks: Partial<NxPlugin> = {}) => {
      const plugin = new LoadedNxPlugin(
        {
          name: 'plugin',
          createNodes: ['**/x.ts', () => []],
          createDependencies,
          ...hooks,
        },
        'plugin'
      );
      plugin.notifyPhaseAborted = vi.fn();
      return plugin;
    };
    const build = async (
      cache: FileMapCache | null,
      {
        plugins = [createPlugin()],
        fileMap = files(),
        projectRootMap = projects(),
      }: {
        plugins?: LoadedNxPlugin[];
        fileMap?: FileMap;
        projectRootMap?: Record<string, ProjectConfiguration>;
      } = {}
    ) => {
      createDependencies.mockClear();
      const { projectGraph, projectFileMapCache } =
        await buildProjectGraphUsingProjectFileMap(
          projectRootMap,
          {},
          fileMap,
          {} as NxWorkspaceFilesExternals,
          cache,
          plugins,
          {}
        );
      return {
        dependencies: projectGraph.dependencies,
        // As the next process reads it.
        cache: JSON.parse(JSON.stringify(projectFileMapCache)) as FileMapCache,
        reusedCache: projectFileMapCache === cache,
      };
    };

    it('skips createDependencies and keeps every dependency', async () => {
      const first = await build(null);
      expect(createDependencies).toHaveBeenCalledTimes(1);
      expect(first.dependencies).toEqual({
        a: [{ source: 'a', target: 'b', type: 'static' }],
        b: [{ source: 'b', target: 'c', type: 'implicit' }],
        c: [],
      });

      const plugin = createPlugin();
      const second = await build(first.cache, { plugins: [plugin] });
      expect(createDependencies).not.toHaveBeenCalled();
      expect(second.reusedCache).toBe(true);
      expect(second.dependencies).toEqual(first.dependencies);
      expect(plugin.notifyPhaseAborted).toHaveBeenCalledExactlyOnceWith(
        'graph',
        'createNodes'
      );

      const third = await build(second.cache);
      expect(createDependencies).not.toHaveBeenCalled();
      expect(third.dependencies).toEqual(first.dependencies);
    });

    it.each<[string, (fileMap: ReturnType<typeof files>) => void]>([
      ['a changed file', (f) => (f.projectFileMap.a[0].hash = 'x2')],
      ['a changed root file', (f) => (f.nonProjectFiles[0].hash = 'r2')],
      ['a removed file', (f) => f.projectFileMap.a.pop()],
      ['the last file of a project removed', (f) => f.projectFileMap.b.pop()],
      ['a removed root file', (f) => f.nonProjectFiles.pop()],
    ])('calls createDependencies after %s', async (_, change) => {
      const { cache } = await build(null);
      const fileMap = files();
      change(fileMap);
      await build(cache, { fileMap });
      expect(createDependencies).toHaveBeenCalledTimes(1);
    });

    it('calls createDependencies when a project changed without its files', async () => {
      const { cache } = await build(null);
      const projectRootMap = projects();
      projectRootMap.a.targets = { build: { command: 'other' } };
      await build(cache, { projectRootMap });
      expect(createDependencies).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['nx.json', '{"namedInputs":{"default":[]}}'],
      ['tsconfig.base.json', '{"compilerOptions":{"paths":{}}}'],
    ])(
      'calls createDependencies when only %s changed',
      async (file, content) => {
        const tempFs = new TempFs('build-project-graph-settings');
        try {
          await tempFs.createFiles({
            'nx.json': '{}',
            'package.json': '{}',
            'tsconfig.base.json': '{"compilerOptions":{}}',
          });
          const { cache } = await build(null);
          await build(cache);
          expect(createDependencies).not.toHaveBeenCalled();

          tempFs.createFileSync(file, content);
          await build(cache);
          expect(createDependencies).toHaveBeenCalledTimes(1);
        } finally {
          tempFs.cleanup();
        }
      }
    );

    describe('when the environment changed', () => {
      afterEach(() => vi.unstubAllEnvs());

      it('calls createDependencies, which can read it', async () => {
        const plugins = [
          createPlugin({
            createDependencies: () => [
              { source: 'a', target: process.env.MY_TARGET, type: 'implicit' },
            ],
          }),
        ];
        vi.stubEnv('MY_TARGET', 'b');
        const first = await build(null, { plugins });
        expect(first.dependencies.a[0].target).toBe('b');

        vi.stubEnv('MY_TARGET', 'c');
        const second = await build(first.cache, { plugins });
        expect(second.reusedCache).toBe(false);
        expect(second.dependencies.a).toEqual([
          { source: 'a', target: 'c', type: 'implicit' },
        ]);
        expect((await build(second.cache, { plugins })).reusedCache).toBe(true);
      });

      it.each([
        ['TERM_SESSION_ID', 'another-terminal'],
        ['PATH', ['/repo/node_modules/.bin', process.env.PATH].join(delimiter)],
      ])(
        'skips createDependencies when only %s differs by how Nx was started',
        async (name, value) => {
          const { cache } = await build(null);
          vi.stubEnv(name, value);
          await build(cache);
          expect(createDependencies).not.toHaveBeenCalled();
        }
      );
    });

    it.each<[string, Partial<NxPlugin>]>([
      ['has createMetadata', { createMetadata: () => ({}) }],
      ['has no createNodes', { createNodes: undefined }],
    ])('calls createDependencies of a plugin that %s', async (_, hooks) => {
      const plugins = [createPlugin(hooks)];
      const first = await build(null, { plugins });
      const second = await build(first.cache, { plugins });
      expect(createDependencies).toHaveBeenCalledTimes(1);
      expect(plugins[0].notifyPhaseAborted).not.toHaveBeenCalled();
      expect(second.dependencies).toEqual(first.dependencies);
    });

    describe('for a plugin that is not skipped', () => {
      let target: string;
      let sourceFile: string | undefined;
      let seen: FileMap;
      const other = () =>
        createPlugin({
          name: 'other',
          createMetadata: () => ({}),
          createDependencies: (_, { fileMap }) => {
            seen = structuredClone(fileMap);
            const type = sourceFile ? 'static' : 'implicit';
            return [{ source: 'a', target, type, sourceFile }] as any;
          },
        });
      beforeEach(() => {
        target = 'b';
        sourceFile = undefined;
      });

      it('picks up what it reads from outside the workspace files', async () => {
        const plugins = [other()];
        const first = await build(null, { plugins });
        expect(first.dependencies.a[0].target).toBe('b');

        target = 'c';
        const second = await build(first.cache, { plugins });
        expect(second.dependencies.a).toEqual([
          { source: 'a', target: 'c', type: 'implicit' },
        ]);
        expect(plugins[0].notifyPhaseAborted).not.toHaveBeenCalled();

        target = 'b';
        const third = await build(second.cache, { plugins });
        expect(third.dependencies.a[0].target).toBe('b');
      });

      it('gives it the files without the dependencies of the last build', async () => {
        const plugins = [createPlugin(), other()];
        const first = await build(null, { plugins });
        expect(seen).toEqual(files());
        const second = await build(first.cache, { plugins });
        expect(seen).toEqual(files());
        expect(second.dependencies).toEqual(first.dependencies);
      });

      it('saves the file map again only when a file gained its first dependency', async () => {
        const plugins = [createPlugin(), other()];
        const first = await build(null, { plugins });
        expect((await build(first.cache, { plugins })).reusedCache).toBe(true);

        sourceFile = 'a/y.ts';
        const second = await build(first.cache, { plugins });
        expect(second.reusedCache).toBe(false);
        expect(second.cache.fileMap.projectFileMap.a[1].deps).toEqual(['b']);
        expect((await build(second.cache, { plugins })).reusedCache).toBe(true);
      });
    });

    it('gives createMetadata the dependencies of the skipped plugins', async () => {
      const seen: ProjectGraph['dependencies'][] = [];
      const createMetadata = (graph: ProjectGraph) => {
        seen.push(structuredClone(graph.dependencies));
        return {};
      };
      const plugins = [
        createPlugin(),
        new LoadedNxPlugin({ name: 'metadata', createMetadata }, 'metadata'),
      ];
      const first = await build(null, { plugins });
      await build(first.cache, { plugins });
      expect(createDependencies).not.toHaveBeenCalled();
      expect(seen[0].a).toHaveLength(1);
      expect(seen[1]).toEqual(seen[0]);
    });
  });
});
