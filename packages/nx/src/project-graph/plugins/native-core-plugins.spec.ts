import { TempFs } from '../../internal-testing-utils/temp-fs';

// The Rust core plugins against the TS plugins they replace, on the same
// workspaces.
describe('native core plugins', () => {
  let fs: TempFs;

  beforeEach(() => {
    fs = new TempFs('native-core-plugins');
  });

  afterEach(() => fs.cleanup());

  async function both(
    plugin: 'package-json' | 'project-json',
    files: Record<string, unknown>,
    nxJson: Record<string, unknown> = {}
  ) {
    fs.createFilesSync(
      Object.fromEntries(
        Object.entries({ 'package-lock.json': {}, ...files }).map(
          ([path, content]) => [
            path,
            typeof content === 'string' ? content : JSON.stringify(content),
          ]
        )
      )
    );
    const { createNodesWithNativeCorePlugin } =
      await import('../../native-bindings');
    const { readPackageJsonEnvironment } =
      await import('./native-core-plugins');
    const ts =
      plugin === 'package-json'
        ? (await import('../../plugins/package-json')).createNodes
        : (await import('../../plugins/project-json/build-nodes/project-json'))
            .ProjectJsonProjectsPlugin.createNodes!;
    const { globWithWorkspaceContextSync } =
      await import('../../utils/workspace-context');
    const configFiles = globWithWorkspaceContextSync(fs.tempDir, [ts[0]]);
    const context = { workspaceRoot: fs.tempDir, nxJsonConfiguration: nxJson };

    const settle = async (run: () => unknown) => {
      try {
        return { results: await run() };
      } catch (e: any) {
        return {
          errors: e.errors.map(([file]: [string]) => file),
          results: e.partialResults,
        };
      }
    };
    const expected = await settle(() =>
      ts[1](configFiles, undefined, context as any)
    );
    const native = createNodesWithNativeCorePlugin(
      `nx/core/${plugin}`,
      configFiles,
      fs.tempDir,
      nxJson as any,
      readPackageJsonEnvironment(fs.tempDir)
    );
    const actual = native.errors.length
      ? {
          errors: native.errors.map(([file]) => file),
          results: native.results,
        }
      : { results: native.results };
    // A comparison of two empty answers proves nothing.
    expect(native.results.length + native.errors.length).toBeGreaterThan(0);
    return { expected: sorted(expected), actual: sorted(actual) };
  }

  function sorted(value: unknown): unknown {
    const plain = JSON.parse(JSON.stringify(value));
    const walk = (v: unknown): unknown =>
      Array.isArray(v)
        ? v.map(walk)
        : v && typeof v === 'object'
          ? Object.fromEntries(
              Object.keys(v)
                .sort()
                .map((k) => [k, walk((v as any)[k])])
            )
          : v;
    return walk(plain);
  }

  it('reads project.json files', async () => {
    const { expected, actual } = await both('project-json', {
      'project.json': { name: 'root' },
      'apps/a/project.json': {
        name: 'a',
        targets: { build: { command: 'echo', dependsOn: ['...', '^build'] } },
      },
      'libs/b/project.json': '{\n  // a comment\n  "root": "libs/custom",\n}',
    });
    expect(actual).toEqual(expected);
  });

  it('reports a malformed project.json', async () => {
    const { expected, actual } = await both('project-json', {
      'apps/a/project.json': { name: 'a' },
      'apps/b/project.json': '{ "name": ',
    });
    expect(actual).toEqual(expected);
    expect((actual as any).errors).toEqual(['apps/b/project.json']);
  });

  it('infers projects from package manager workspaces', async () => {
    const { expected, actual } = await both('package-json', {
      'package.json': {
        name: 'root',
        workspaces: ['packages/*', '!packages/skip'],
      },
      'packages/a/package.json': {
        name: '@scope/a',
        version: '1.0.0',
        description: 'A',
        main: 'index.js',
        exports: { '.': { require: './index.js' } },
        keywords: ['k1', 'k2'],
        scripts: { build: 'tsc', test: 'jest' },
        nx: {
          tags: ['scope:a'],
          targets: {
            build: { dependsOn: ['^build'] },
            lint: { command: 'eslint .' },
          },
          metadata: { description: 'from nx' },
        },
      },
      'packages/b/package.json': {
        name: 'b',
        private: true,
        scripts: { a: 'x', b: 'y' },
        nx: { includedScripts: ['a'] },
      },
      'packages/skip/package.json': { name: 'skip' },
      'other/c/package.json': { name: 'c' },
      'other/d/package.json': { name: 'd' },
      'other/d/project.json': {
        targets: {
          build: { executor: 'nx:run-commands' },
          test: { executor: 'nx:run-script', options: { script: 'test' } },
        },
      },
    });
    expect(actual).toEqual(expected);
  });

  it('applies nx-release-publish target defaults and workspace layout', async () => {
    const { expected, actual } = await both(
      'package-json',
      {
        'package.json': { name: 'root', workspaces: ['apps/*', 'libs/*'] },
        'apps/a/package.json': { name: 'a' },
        'libs/b/package.json': { name: 'b', nx: { name: 'renamed' } },
      },
      {
        workspaceLayout: { appsDir: 'apps', libsDir: 'libs' },
        targetDefaults: {
          'nx-release-publish': {
            dependsOn: ['build'],
            options: { tag: 'next' },
          },
        },
      }
    );
    expect(actual).toEqual(expected);
  });

  it('reads pnpm and lerna workspaces', async () => {
    const { expected, actual } = await both('package-json', {
      'package.json': { name: 'root', nx: {} },
      'pnpm-workspace.yaml': 'packages:\n  - "pnpm/*"\n',
      'lerna.json': { packages: ['lerna/*'] },
      'pnpm/a/package.json': { name: 'a' },
      'lerna/b/package.json': { name: 'b' },
    });
    expect(actual).toEqual(expected);
  });

  it.each([
    [
      'pnpm-workspace.yaml',
      'packages:\n  - "packages/*"\n  - "!packages/skip"\n  - "!packages/also-skip"\n',
    ],
    [
      'lerna.json',
      { packages: ['packages/*', '!packages/skip', '!packages/also-skip'] },
    ],
  ])('leaves out projects %s negates', async (file, content) => {
    const { expected, actual } = await both('package-json', {
      'package.json': { name: 'root' },
      [file]: content,
      'packages/vite/package.json': { name: 'vite' },
      'packages/skip/package.json': { name: 'skip' },
      'packages/also-skip/package.json': { name: 'also-skip' },
    });
    expect(actual).toEqual(expected);
    expect((actual as any).results.map(([path]: [string]) => path)).toEqual([
      'packages/vite/package.json',
    ]);
  });

  it.each([
    [
      'only libsDir',
      { libsDir: 'packages' },
      { '.': undefined, example: undefined, 'packages/mylib': 'library' },
    ],
    [
      'empty appsDir and libsDir',
      { appsDir: '', libsDir: '' },
      { '.': 'library', example: 'library', 'packages/mylib': 'library' },
    ],
  ])(
    'infers project types with %s',
    async (_, workspaceLayout, projectTypes) => {
      const { expected, actual } = await both(
        'package-json',
        {
          'package.json': {
            name: 'root',
            nx: {},
            workspaces: ['example', 'packages/*'],
          },
          'example/package.json': { name: 'example' },
          'packages/mylib/package.json': { name: 'mylib' },
        },
        { workspaceLayout }
      );
      expect(actual).toEqual(expected);
      const found = Object.fromEntries(
        (actual as any).results.flatMap(([, { projects }]: [string, any]) =>
          Object.entries<any>(projects).map(([root, project]) => [
            root,
            project.projectType,
          ])
        )
      );
      expect(found).toEqual(projectTypes);
    }
  );

  it('merges target groups from nx.metadata with the inferred ones', async () => {
    const { expected, actual } = await both('package-json', {
      'package.json': {
        name: 'root',
        scripts: { build: 'echo 1' },
        nx: { metadata: { foo: 'bar', targetGroups: { Custom: ['lint'] } } },
      },
    });
    expect(actual).toEqual(expected);
    expect((actual as any).results[0][1].projects['.'].metadata).toMatchObject({
      foo: 'bar',
      targetGroups: { 'NPM Scripts': ['build'], Custom: ['lint'] },
    });
  });

  it('requires a name on a root package.json project', async () => {
    const { expected, actual } = await both('package-json', {
      'package.json': { workspaces: ['packages/*'], nx: {} },
      'packages/a/package.json': { name: 'a' },
    });
    expect(actual).toEqual(expected);
    expect((actual as any).errors).toEqual(['package.json']);
  });
});
