import { WorkspaceContext } from '../native-bindings/index';
import { TempFs } from '../internal-testing-utils/temp-fs';
import { NxJsonConfiguration } from '../config/nx-json';
import { cacheDirectoryForWorkspace } from '../utils/cache-directory';

describe('Workspace Context', () => {
  it('should gather workspace file information', async () => {
    const fs = new TempFs('workspace-files');
    const nxJson: NxJsonConfiguration = {};
    await fs.createFiles({
      './nx.json': JSON.stringify(nxJson),
      './package.json': JSON.stringify({
        name: 'repo-name',
        version: '0.0.0',
        dependencies: {},
      }),
      './libs/project1/project.json': JSON.stringify({
        name: 'project1',
      }),
      './libs/project1/index.js': '',
      './libs/project2/project.json': JSON.stringify({
        name: 'project2',
      }),
      './libs/project2/index.js': '',
      './libs/project3/project.json': JSON.stringify({
        name: 'project3',
      }),
      './libs/project3/index.js': '',
      './libs/nested/project/project.json': JSON.stringify({
        name: 'nested-project',
      }),
      './libs/nested/project/index.js': '',
      './libs/package-project/package.json': JSON.stringify({
        name: 'package-project',
      }),
      './libs/package-project/index.js': '',
      './nested/non-project/file.txt': '',
    });

    const context = new WorkspaceContext(
      fs.tempDir,
      cacheDirectoryForWorkspace(fs.tempDir)
    );
    let { projectFileMap, globalFiles } = await context.getWorkspaceFiles({
      'libs/project1': 'project1',
      'libs/project2': 'project2',
      'libs/project3': 'project3',
      'libs/nested/project': 'nested-project',
      'libs/package-project': 'package-project',
    });

    expect(projectFileMap).toMatchInlineSnapshot(`
      {
        "nested-project": [
          {
            "file": "libs/nested/project/index.js",
            "hash": "3244421341483603138",
          },
          {
            "file": "libs/nested/project/project.json",
            "hash": "2709826705451517790",
          },
        ],
        "package-project": [
          {
            "file": "libs/package-project/index.js",
            "hash": "3244421341483603138",
          },
          {
            "file": "libs/package-project/package.json",
            "hash": "1637510190365604632",
          },
        ],
        "project1": [
          {
            "file": "libs/project1/index.js",
            "hash": "3244421341483603138",
          },
          {
            "file": "libs/project1/project.json",
            "hash": "13466615737813422520",
          },
        ],
        "project2": [
          {
            "file": "libs/project2/index.js",
            "hash": "3244421341483603138",
          },
          {
            "file": "libs/project2/project.json",
            "hash": "1088730393343835373",
          },
        ],
        "project3": [
          {
            "file": "libs/project3/index.js",
            "hash": "3244421341483603138",
          },
          {
            "file": "libs/project3/project.json",
            "hash": "4575237344652189098",
          },
        ],
      }
    `);
    expect(globalFiles).toMatchInlineSnapshot(`
      [
        {
          "file": "nested/non-project/file.txt",
          "hash": "3244421341483603138",
        },
        {
          "file": "nx.json",
          "hash": "1389868326933519382",
        },
        {
          "file": "package.json",
          "hash": "14409636362330144230",
        },
      ]
    `);
  });

  it('should assign files to the root project if it exists', async () => {
    const fs = new TempFs('workspace-files');
    const nxJson: NxJsonConfiguration = {};
    await fs.createFiles({
      './nx.json': JSON.stringify(nxJson),
      './package.json': JSON.stringify({
        name: 'repo-name',
        version: '0.0.0',
        dependencies: {},
      }),
      './project.json': JSON.stringify({
        name: 'repo-name',
      }),
      './src/index.js': '',
      './jest.config.js': '',
    });

    const context = new WorkspaceContext(
      fs.tempDir,
      cacheDirectoryForWorkspace(fs.tempDir)
    );

    const { globalFiles, projectFileMap } = await context.getWorkspaceFiles({
      '.': 'repo-name',
    });

    expect(globalFiles).toEqual([]);
    expect(projectFileMap['repo-name']).toMatchInlineSnapshot(`
      [
        {
          "file": "jest.config.js",
          "hash": "3244421341483603138",
        },
        {
          "file": "nx.json",
          "hash": "1389868326933519382",
        },
        {
          "file": "package.json",
          "hash": "14409636362330144230",
        },
        {
          "file": "project.json",
          "hash": "4357927788053707201",
        },
        {
          "file": "src/index.js",
          "hash": "3244421341483603138",
        },
      ]
    `);
  });

  describe('hashing', () => {
    let context: WorkspaceContext;
    let fs: TempFs;

    beforeEach(async () => {
      fs = new TempFs('workspace-files');

      const files = {};
      for (let i = 0; i < 1000; i++) {
        files[`file${i}.txt`] = i.toString();
      }

      await fs.createFiles(files);

      context = new WorkspaceContext(
        fs.tempDir,
        cacheDirectoryForWorkspace(fs.tempDir)
      );
    });

    it('should hash consistently when nothing changes', () => {
      let hash = context.hashFilesMatchingGlob(['**/*.txt']);
      for (let i = 0; i < 100; i++) {
        const newContext = new WorkspaceContext(
          fs.tempDir,
          cacheDirectoryForWorkspace(fs.tempDir)
        );
        expect(newContext.hashFilesMatchingGlob(['**/*.txt'])).toEqual(hash);
      }
    });

    it('should hash differently if a file is renamed', () => {
      let hash1 = context.hashFilesMatchingGlob(['**/*.txt']);
      const newContext = new WorkspaceContext(
        fs.tempDir,
        cacheDirectoryForWorkspace(fs.tempDir)
      );
      fs.renameFile('file0.txt', 'file00.txt');
      let hash2 = newContext.hashFilesMatchingGlob(['**/*.txt']);
      expect(hash1).not.toEqual(hash2);
    });
  });

  describe('hashing glob groups', () => {
    let context: WorkspaceContext;
    let fs: TempFs;

    beforeEach(async () => {
      fs = new TempFs('workspace-files');
      await fs.createFiles({
        'package.json': '{}',
        'pnpm-lock.yaml': '',
        'tsconfig.base.json': '{}',
        'eslint.config.js': '',
        'libs/a/.eslintignore': '',
        'libs/a/tsconfig.json': '{}',
        'libs/a/src/index.ts': 'a',
        'libs/a/src/index.spec.ts': 'a',
        'libs/a/nested/tsconfig.json': '{}',
        'libs/a/nested/src/deep.ts': 'deep',
        'libs/a-b/src/index.ts': 'a-b',
        'libs/a.ts': '',
        'libs/b/eslint.config.js': '',
        'libs/b/src/index.ts': 'b',
        'apps/@scope/pkg/src/main.ts': 'scoped',
      });
      context = new WorkspaceContext(
        fs.tempDir,
        cacheDirectoryForWorkspace(fs.tempDir)
      );
    });

    afterEach(() => {
      context = null;
      fs.reset();
    });

    const groups = [
      [
        'libs/a/**/*',
        'eslint.config.js',
        'libs/a/.eslintignore',
        'pnpm-lock.yaml',
        'tsconfig.base.json',
        'libs/a/tsconfig.json',
      ],
      ['libs/a/nested/**/*', 'pnpm-lock.yaml', 'libs/a/tsconfig.json'],
      ['libs/a-b/**/*', 'pnpm-lock.yaml', 'libs/a-b/.eslintignore'],
      ['libs/b/**/*', 'libs/b/eslint.config.js', 'eslint.config.js'],
      ['apps/@scope/pkg/**/*', 'pnpm-lock.yaml'],
      ['**/*', 'pnpm-lock.yaml'],
      ['libs/**/*.spec.ts', 'pnpm-lock.yaml'],
      ['libs/missing/**/*', 'missing.json'],
    ];

    it('should match the single-glob hasher for every group', () => {
      const hashes = context.hashFilesMatchingGlobs(groups);
      expect(hashes).toHaveLength(groups.length);
      groups.forEach((globs, i) => {
        // A non-empty exclude keeps the single-glob hasher on its scanning path.
        expect(hashes[i]).toEqual(
          context.hashFilesMatchingGlob(globs, ['never/**'])
        );
      });
    });

    it('should hash the same with or without an exclude for a single group', () => {
      for (const globs of groups) {
        expect(context.hashFilesMatchingGlob(globs)).toEqual(
          context.hashFilesMatchingGlob(globs, ['never/**'])
        );
      }
    });

    it('should treat an empty group as every file, as the scan does', () => {
      const [empty, everything] = context.hashFilesMatchingGlobs([
        [],
        ['**/*'],
      ]);
      expect(empty).toEqual(everything);
      expect(context.hashFilesMatchingGlob([])).toEqual(everything);
      expect(context.hashFilesMatchingGlob([], ['never/**'])).toEqual(
        everything
      );
    });

    it('should not let sibling or nested projects leak into a root', () => {
      const [a, nested, aDash] = context.hashFilesMatchingGlobs([
        ['libs/a/**/*'],
        ['libs/a/nested/**/*'],
        ['libs/a-b/**/*'],
      ]);
      expect(new Set([a, nested, aDash]).size).toBe(3);

      fs.writeFile('libs/a-b/src/other.ts', 'changed');
      const next = new WorkspaceContext(
        fs.tempDir,
        cacheDirectoryForWorkspace(fs.tempDir)
      );
      const [a2, nested2, aDash2] = next.hashFilesMatchingGlobs([
        ['libs/a/**/*'],
        ['libs/a/nested/**/*'],
        ['libs/a-b/**/*'],
      ]);
      expect(a2).toEqual(a);
      expect(nested2).toEqual(nested);
      expect(aDash2).not.toEqual(aDash);
    });

    it('should change when a shared literal input changes', () => {
      const [before] = context.hashFilesMatchingGlobs([groups[0]]);
      fs.writeFile('tsconfig.base.json', '{"changed":true}');
      const next = new WorkspaceContext(
        fs.tempDir,
        cacheDirectoryForWorkspace(fs.tempDir)
      );
      const [after] = next.hashFilesMatchingGlobs([groups[0]]);
      expect(after).not.toEqual(before);
    });
  });

  describe('globbing', () => {
    let context: WorkspaceContext;
    let fs: TempFs;

    beforeEach(async () => {
      fs = new TempFs('workspace-files');

      await fs.createFiles({
        'file.txt': '',
        'file.css': '',
        'file.js': '',
      });

      context = new WorkspaceContext(
        fs.tempDir,
        cacheDirectoryForWorkspace(fs.tempDir)
      );
    });

    afterEach(() => {
      context = null;
      fs.reset();
    });

    it('should glob', () => {
      const results = context.glob(['**/*.txt']);
      expect(results).toContain('file.txt');
      expect(results).not.toContain('file.css');
      expect(results).not.toContain('file.js');
    });

    it('should glob and exclude patterns', () => {
      const results = context.glob(['**/*'], ['**/*.txt']);
      expect(results).not.toContain('file.txt');
      expect(results).toContain('file.css');
      expect(results).toContain('file.js');
    });

    it('should glob and not exclude if exclude is empty', () => {
      const results = context.glob(['**/*'], []);
      expect(results).toContain('file.txt');
      expect(results).toContain('file.css');
      expect(results).toContain('file.js');
    });
  });

  // describe('errors', () => {
  //   it('it should infer names of configuration files without a name', async () => {
  //     const fs = new TempFs('workspace-files');
  //     const nxJson: NxJsonConfiguration = {};
  //     await fs.createFiles({
  //       './nx.json': JSON.stringify(nxJson),
  //       './package.json': JSON.stringify({
  //         name: 'repo-name',
  //         version: '0.0.0',
  //         dependencies: {},
  //       }),
  //       './libs/project1/project.json': JSON.stringify({
  //         name: 'project1',
  //       }),
  //       './libs/project1/index.js': '',
  //       './libs/project2/project.json': JSON.stringify({}),
  //     });
  //
  //     let globs = ['project.json', '**/project.json', 'libs/*/package.json'];
  //     expect(getWorkspaceFilesNative(fs.tempDir, globs).projectFileMap)
  //       .toMatchInlineSnapshot(`
  //       {
  //         "libs/project1": [
  //           {
  //             "file": "libs/project1/index.js",
  //             "hash": "3244421341483603138",
  //           },
  //           {
  //             "file": "libs/project1/project.json",
  //             "hash": "13466615737813422520",
  //           },
  //         ],
  //         "libs/project2": [
  //           {
  //             "file": "libs/project2/project.json",
  //             "hash": "1389868326933519382",
  //           },
  //         ],
  //       }
  //     `);
  //   });
  //
  //   it('handles comments', async () => {
  //     const fs = new TempFs('workspace-files');
  //     const nxJson: NxJsonConfiguration = {};
  //     await fs.createFiles({
  //       './nx.json': JSON.stringify(nxJson),
  //       './package.json': JSON.stringify({
  //         name: 'repo-name',
  //         version: '0.0.0',
  //         dependencies: {},
  //       }),
  //       './libs/project1/project.json': `{
  //       "name": "temp"
  //       // this should not fail
  //       }`,
  //       './libs/project1/index.js': '',
  //     });
  //
  //     let globs = ['project.json', '**/project.json', 'libs/*/package.json'];
  //     expect(() => getWorkspaceFilesNative(fs.tempDir, globs)).not.toThrow();
  //   });
  //
  //   it('handles extra comma', async () => {
  //     const fs = new TempFs('workspace-files');
  //     const nxJson: NxJsonConfiguration = {};
  //     await fs.createFiles({
  //       './nx.json': JSON.stringify(nxJson),
  //       './package.json': JSON.stringify({
  //         name: 'repo-name',
  //         version: '0.0.0',
  //         dependencies: {},
  //       }),
  //       './libs/project1/project.json': `{
  //       "name": "temp",
  //       }`,
  //       './libs/project1/index.js': '',
  //     });
  //
  //     let globs = ['**/project.json'];
  //     expect(() => getWorkspaceFilesNative(fs.tempDir, globs)).not.toThrow();
  //   });
  // });
});

describe('WorkspaceContext.ready', () => {
  it('resolves once the files exist without blocking the event loop while the walk runs', async () => {
    const { WorkspaceContext } = require('../native-bindings/index');
    const { TempFs } = require('../internal-testing-utils/temp-fs');
    const fs = new TempFs('workspace-context-ready');
    const files: Record<string, string> = {};
    for (let i = 0; i < 4000; i++)
      files[`dir-${i % 40}/file-${i}.ts`] = `export const v${i} = ${i};`;
    await fs.createFiles(files);
    const ctx = new WorkspaceContext(
      fs.tempDir,
      fs.tempDir + '/.nx/workspace-data'
    );

    let ticks = 0;
    const timer = setInterval(() => ticks++, 1);
    try {
      await ctx.ready();
      expect(ctx.glob(['dir-3/**']).length).toBe(100);
      // A blocked loop cannot run timers; the walk of 4000 files is long enough
      // for at least one tick to land while it runs.
      expect(ticks).toBeGreaterThan(0);
    } finally {
      clearInterval(timer);
      fs.cleanup();
    }
  });

  it('reads workspaceRoot while ready() is pending', async () => {
    const fs = new TempFs('workspace-context-ready-root');
    await fs.createFiles({ 'index.ts': '' });
    const ctx = new WorkspaceContext(
      fs.tempDir,
      fs.tempDir + '/.nx/workspace-data'
    );
    try {
      const pending = ctx.ready();
      expect(ctx.workspaceRoot).toBe(fs.tempDir);
      await pending;
    } finally {
      fs.cleanup();
    }
  });
});
