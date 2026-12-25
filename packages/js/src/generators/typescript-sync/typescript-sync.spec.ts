import {
  type NxJsonConfiguration,
  readJson,
  readNxJson,
  updateJson,
  updateNxJson,
  writeJson,
  type ProjectGraph,
  type Tree,
} from '@nx/devkit';
import { flushChanges, FsTree } from '@nx/devkit/internal';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as ts from 'typescript';
import { syncGenerator, toWorkspaceRelativePath } from './typescript-sync';

function readNxJsonOrThrow(tree: Tree): NxJsonConfiguration {
  const nxJson = readNxJson(tree);
  if (!nxJson) throw new Error('nx.json not found');
  return nxJson;
}

let projectGraph: ProjectGraph;
vi.mock('@nx/devkit', async () => ({
  ...(await vi.importActual<any>('@nx/devkit')),
  createProjectGraphAsync: vi.fn(() => Promise.resolve(projectGraph)),
  formatFiles: vi.fn(() => Promise.resolve()),
}));

describe('syncGenerator()', () => {
  let tree: Tree;

  function addProject(
    name: string,
    dependencies: string[] = [],
    extraRuntimeTsConfigs: string[] = [],
    root: string = `packages/${name}`
  ) {
    projectGraph.nodes[name] = {
      name,
      type: 'lib',
      data: { root },
    };
    projectGraph.dependencies[name] = dependencies.map((dep) => ({
      type: 'static',
      source: name,
      target: dep,
    }));
    writeJson(tree, `${root}/tsconfig.json`, {
      compilerOptions: {
        composite: true,
      },
    });
    for (const runtimeTsConfigFileName of extraRuntimeTsConfigs) {
      writeJson(tree, `${root}/${runtimeTsConfigFileName}`, {
        compilerOptions: {
          composite: true,
        },
      });
    }
    writeJson(tree, `${root}/package.json`, {
      name: name,
      version: '0.0.0',
      dependencies: dependencies.reduce(
        (acc, dep) => ({ ...acc, [dep]: '0.0.0' }),
        {}
      ),
    });
  }

  function addProjectWithImplicitDependencies(
    name: string,
    implicitDependencies: string[]
  ) {
    addProject(name);
    projectGraph.nodes[name].data.implicitDependencies = implicitDependencies;
  }

  beforeEach(async () => {
    tree = createTreeWithEmptyWorkspace();
    projectGraph = {
      nodes: {},
      dependencies: {},
    };

    writeJson(tree, 'nx.json', {
      // Wire up the @nx/js/typescript plugin with default options
      plugins: ['@nx/js/typescript'],
    });

    // Root tsconfigs
    writeJson(tree, 'tsconfig.json', {
      compilerOptions: {
        composite: true,
      },
    });
    writeJson(tree, 'tsconfig.options.json', {
      compilerOptions: {
        composite: true,
      },
    });

    // b => a
    addProject('a');
    addProject('b', ['a']);
  });

  it('should error if there is no root tsconfig.json', async () => {
    tree.delete('tsconfig.json');

    await expect(syncGenerator(tree)).rejects.toMatchInlineSnapshot(
      `[SyncError: Missing root "tsconfig.json"]`
    );
  });

  it('should not make changes when references are set regardless their order and/or there are unformatted files', async () => {
    // c => b => a
    // d => b => a
    //   => a
    // e => d => b => a
    addProject('c', ['b']);
    addProject('d', ['b', 'a']);
    addProject('e', ['d']);
    // set all expected references but in a different order
    updateJson(tree, 'tsconfig.json', (json) => ({
      ...json,
      references: [
        { path: './packages/c' },
        { path: './packages/a' },
        { path: './packages/b' },
        { path: './packages/e' },
        { path: './packages/d' },
      ],
    }));
    writeJson(tree, 'packages/a/tsconfig.lib.json', {
      compilerOptions: {
        composite: true,
      },
    });
    // unformatted tsconfig.lib.json to test that it doesn't get picked up as a change
    tree.write(
      'packages/b/tsconfig.lib.json',
      `{
      "compilerOptions": {
        "composite": true,
      },
            "references": [     { "path": "../a/tsconfig.lib.json" }
]}`
    );
    writeJson(tree, 'packages/c/tsconfig.lib.json', {
      compilerOptions: {
        composite: true,
      },
      references: [{ path: '../b/tsconfig.lib.json' }],
    });
    writeJson(tree, 'packages/d/tsconfig.lib.json', {
      compilerOptions: {
        composite: true,
      },
      references: [
        { path: '../b/tsconfig.lib.json' },
        { path: '../a/tsconfig.lib.json' },
      ],
    });
    writeJson(tree, 'packages/e/tsconfig.lib.json', {
      compilerOptions: {
        composite: true,
      },
      references: [{ path: '../d/tsconfig.lib.json' }],
    });
    const changesBeforeSyncing = tree
      .listChanges()
      .map((c) => [c.path, c.type, c.content?.toString('utf-8')]);

    await syncGenerator(tree);

    expect(
      tree
        .listChanges()
        .map((c) => [c.path, c.type, c.content?.toString('utf-8')])
    ).toStrictEqual(changesBeforeSyncing);
  });

  it('should return an out of sync message and details when there are missing and stale references', async () => {
    writeJson(tree, 'tsconfig.json', {
      compilerOptions: { composite: true },
      references: [
        { path: './packages/c' }, // non-existing reference
      ],
    });
    writeJson(tree, 'packages/b/tsconfig.json', {
      compilerOptions: { composite: true },
      references: [
        { path: './some/thing' },
        { path: './another/one' },
        { path: '../c' }, // non-existing reference
      ],
    });
    writeJson(tree, `packages/b/tsconfig.lib.json`, {
      compilerOptions: { composite: true },
    });

    const result = await syncGenerator(tree);

    expect((result as any).outOfSyncMessage).toBe(
      'Some TypeScript configuration files are missing project references to the projects they depend on, contain stale project references, or have duplicate project references.'
    );
    expect((result as any).outOfSyncDetails).toStrictEqual([
      'tsconfig.json:',
      '  - Missing references: packages/a/tsconfig.json, packages/b/tsconfig.json', // there's no runtime tsconfig file, so there should be external references
      '  - Stale references: packages/c/tsconfig.json',
      'packages/b/tsconfig.lib.json:',
      '  - Missing references: packages/a/tsconfig.json',
      'packages/b/tsconfig.json:',
      '  - Stale references: packages/c/tsconfig.json', // there's a runtime tsconfig file, so there shouldn't be any external references
    ]);
  });

  describe('root tsconfig.json', () => {
    it('should sync project references to the tsconfig.json', async () => {
      expect(readJson(tree, 'tsconfig.json').references).toBeUndefined();

      await syncGenerator(tree);

      const rootTsconfig = readJson(tree, 'tsconfig.json');
      expect(rootTsconfig.references).toMatchInlineSnapshot(`
        [
          {
            "path": "./packages/a",
          },
          {
            "path": "./packages/b",
          },
        ]
      `);
    });

    it('should respect existing project references and discard non-existing ones in the tsconfig.json', async () => {
      writeJson(tree, 'tsconfig.json', {
        compilerOptions: {
          composite: true,
        },
        // Swapped order and additional manual reference
        references: [
          { path: './packages/b' },
          { path: './packages/a' },
          { path: './packages/c' }, // existing extra reference to a tsconfig.json file in a non-project directory
          { path: './packages/d' }, // non-existing reference
        ],
      });
      writeJson(tree, 'packages/c/tsconfig.json', {
        compilerOptions: {
          composite: true,
        },
      });

      await syncGenerator(tree);

      const rootTsconfig = readJson(tree, 'tsconfig.json');
      expect(rootTsconfig.references).toMatchInlineSnapshot(`
        [
          {
            "path": "./packages/b",
          },
          {
            "path": "./packages/a",
          },
          {
            "path": "./packages/c",
          },
        ]
      `);
    });

    it('should keep existing references to tsconfig files that are not project directories', async () => {
      writeJson(tree, 'tsconfig.json', {
        compilerOptions: {
          composite: true,
        },
        // a missing reference to packages/b forces the references to be rewritten
        references: [
          { path: './packages/a' },
          { path: './tsconfig.workspace.json' },
        ],
      });
      writeJson(tree, 'tsconfig.workspace.json', {
        compilerOptions: {
          composite: true,
        },
      });

      await syncGenerator(tree);

      const rootTsconfig = readJson(tree, 'tsconfig.json');
      expect(rootTsconfig.references).toMatchInlineSnapshot(`
        [
          {
            "path": "./packages/a",
          },
          {
            "path": "./tsconfig.workspace.json",
          },
          {
            "path": "./packages/b",
          },
        ]
      `);
    });

    it('should leave comments outside of references untouched in the tsconfig.json when patching', async () => {
      tree.write(
        'tsconfig.json',
        `{
  // This is a top level comment
  "compilerOptions": {
    "composite": true,
    // This is a nested comment
    "target": "es5"
  }
}
`
      );

      await syncGenerator(tree);

      expect(tree.read('tsconfig.json', 'utf-8')).toMatchInlineSnapshot(`
        "{
          // This is a top level comment
          "compilerOptions": {
            "composite": true,
            // This is a nested comment
            "target": "es5"
          },
          "references": [
            {
              "path": "./packages/a"
            },
            {
              "path": "./packages/b"
            }
          ]
        }
        "
      `);
    });

    it('should not add a reference if the internally referenced tsconfig.json does not have composite: true', async () => {
      // Delete composite from a, causing it to not show up in the final tsconfig.json snapshot
      writeJson(tree, 'packages/a/tsconfig.json', {
        compilerOptions: {},
      });

      await syncGenerator(tree);

      expect(tree.read('tsconfig.json', 'utf-8')).toMatchInlineSnapshot(`
        "{
          "compilerOptions": {
            "composite": true
          },
          "references": [
            {
              "path": "./packages/b"
            }
          ]
        }
        "
      `);
    });

    it('should not report a non-composite project as missing from the root tsconfig.json', async () => {
      addProject('c');
      writeJson(tree, 'packages/c/tsconfig.json', { compilerOptions: {} });
      updateJson(tree, 'tsconfig.json', (json) => ({
        ...json,
        references: [{ path: './packages/a' }, { path: './packages/b' }],
      }));

      const result = await syncGenerator(tree);

      expect((result as any).outOfSyncDetails).toStrictEqual([
        'packages/b/tsconfig.json:',
        '  - Missing references: packages/a/tsconfig.json',
      ]);
    });

    it('should not list the source files of the referenced projects when checking composite', async () => {
      const readDirectory = vi.spyOn(ts.sys, 'readDirectory');

      await syncGenerator(tree);

      expect(readJson(tree, 'tsconfig.json').references).toStrictEqual([
        { path: './packages/a' },
        { path: './packages/b' },
      ]);
      expect(readDirectory).not.toHaveBeenCalled();
      readDirectory.mockRestore();
    });

    it('should detect and report duplicate references in root tsconfig.json', async () => {
      updateJson(tree, 'tsconfig.json', (json) => ({
        ...json,
        references: [
          { path: './packages/a' },
          { path: './packages/b' },
          { path: './packages/a' }, // duplicate
          { path: './packages/b' }, // duplicate
        ],
      }));

      const result = await syncGenerator(tree);

      expect((result as any).outOfSyncMessage).toBe(
        'Some TypeScript configuration files are missing project references to the projects they depend on, contain stale project references, or have duplicate project references.'
      );
      expect((result as any).outOfSyncDetails).toStrictEqual([
        'tsconfig.json:',
        '  - Duplicate references: packages/a/tsconfig.json, packages/b/tsconfig.json',
        'packages/b/tsconfig.json:',
        '  - Missing references: packages/a/tsconfig.json',
      ]);
      const { references } = readJson(tree, 'tsconfig.json');
      expect(references).toStrictEqual([
        { path: './packages/a' },
        { path: './packages/b' },
      ]);
    });
  });

  describe('project level tsconfig.json', () => {
    it('should sync project references to tsconfig.json files where needed', async () => {
      expect(
        readJson(tree, 'packages/b/tsconfig.json').references
      ).toBeUndefined();

      await syncGenerator(tree);

      expect(readJson(tree, 'packages/b/tsconfig.json').references)
        .toMatchInlineSnapshot(`
        [
          {
            "path": "../a",
          },
        ]
      `);
    });

    it('should respect existing internal project references in the tsconfig.json', async () => {
      writeJson(tree, 'packages/b/tsconfig.json', {
        compilerOptions: {
          composite: true,
        },
        // Swapped order and additional manual reference
        references: [
          { path: './some/thing' },
          { path: './another/one' },
          { path: './nested/project1' }, // external nested project reference that's not a dependency
        ],
      });
      addProject('project1', [], [], 'packages/b/nested/project1');

      await syncGenerator(tree);

      const rootTsconfig = readJson(tree, 'packages/b/tsconfig.json');
      // The dependency reference on "a" is added to the start of the array
      expect(rootTsconfig.references).toMatchInlineSnapshot(`
        [
          {
            "path": "../a",
          },
          {
            "path": "./some/thing",
          },
          {
            "path": "./another/one",
          },
        ]
      `);
    });

    it('should prune existing external project references that are no longer dependencies', async () => {
      writeJson(tree, 'packages/b/tsconfig.json', {
        compilerOptions: {
          composite: true,
        },
        references: [
          { path: './some/thing' },
          { path: './another/one' },
          { path: '../c' }, // this is not a dependency, should be pruned
        ],
      });
      // add a project with no dependencies
      addProject('c');
      updateJson(tree, 'packages/c/tsconfig.json', (json) => {
        // this is not a dependency, should be pruned
        json.references = [{ path: '../d' }];
        return json;
      });

      await syncGenerator(tree);

      const bTsconfigJson = readJson(tree, 'packages/b/tsconfig.json');
      // The dependency reference on "a" is added to the start of the array
      expect(bTsconfigJson.references).toMatchInlineSnapshot(`
        [
          {
            "path": "../a",
          },
          {
            "path": "./some/thing",
          },
          {
            "path": "./another/one",
          },
        ]
      `);
      const cTsconfigJson = readJson(tree, 'packages/c/tsconfig.json');
      expect(cTsconfigJson.references).toStrictEqual([]);
    });

    it('should not prune existing external project references that are not dependencies but are git ignored', async () => {
      writeJson(tree, 'packages/b/tsconfig.json', {
        compilerOptions: {
          composite: true,
        },
        references: [
          { path: './some/thing' },
          { path: './another/one' },
          { path: '../../some-path/dir' }, // this is not a dependency but it's git ignored, should not be pruned
          { path: '../c' }, // this is not a dependency and it's not git ignored, should be pruned
        ],
      });
      tree.write('some-path/dir/tsconfig.json', '{}');
      tree.write('.gitignore', 'some-path/dir');

      await syncGenerator(tree);

      const rootTsconfig = readJson(tree, 'packages/b/tsconfig.json');
      // The dependency reference on "a" is added to the start of the array
      expect(rootTsconfig.references).toMatchInlineSnapshot(`
        [
          {
            "path": "../a",
          },
          {
            "path": "./some/thing",
          },
          {
            "path": "./another/one",
          },
          {
            "path": "../../some-path/dir",
          },
        ]
      `);
    });

    it('should not prune existing external project references that are not dependencies but are ignored by .nxignore', async () => {
      writeJson(tree, 'packages/b/tsconfig.json', {
        compilerOptions: {
          composite: true,
        },
        references: [{ path: '../../ignored/dir' }, { path: '../c' }],
      });
      tree.write('ignored/dir/tsconfig.json', '{}');
      tree.write('.nxignore', 'ignored/dir');

      await syncGenerator(tree);

      expect(readJson(tree, 'packages/b/tsconfig.json').references).toEqual([
        { path: '../a' },
        { path: '../../ignored/dir' },
      ]);
    });

    it('should read the ignore files once regardless of the number of references checked', async () => {
      addProject('c', ['a']);
      addProject('d', ['a']);
      for (const name of ['b', 'c', 'd']) {
        writeJson(tree, `packages/${name}/tsconfig.json`, {
          compilerOptions: {
            composite: true,
          },
          references: [{ path: '../x' }, { path: '../y' }, { path: '../z' }],
        });
      }
      tree.write('.gitignore', 'node_modules');
      tree.write('.nxignore', 'tmp');
      const read = vi.spyOn(tree, 'read');

      await syncGenerator(tree);

      const readsOf = (file: string) =>
        read.mock.calls.filter(([path]) => path === file);
      expect(readsOf('.gitignore')).toHaveLength(1);
      expect(readsOf('.nxignore')).toHaveLength(1);
    });

    it('should skip dependencies listed in `nx.sync.ignoredDependencies` and prune existing references for them', async () => {
      // b depends on both a and c, but its tsconfig opts out of c via
      // ignoredDependencies. The reference to c should not be added (and an
      // existing stale one should be pruned).
      addProject('c');
      projectGraph.dependencies['b'].push({
        type: 'static',
        source: 'b',
        target: 'c',
      });
      writeJson(tree, 'packages/b/tsconfig.json', {
        compilerOptions: {
          composite: true,
        },
        references: [{ path: '../c' }],
        nx: {
          sync: {
            ignoredDependencies: ['c'],
          },
        },
      });

      await syncGenerator(tree);

      expect(readJson(tree, 'packages/b/tsconfig.json').references)
        .toMatchInlineSnapshot(`
        [
          {
            "path": "../a",
          },
        ]
      `);
    });

    it('should not prune stale project references from projects included in `nx.sync.ignoredReferences`', async () => {
      writeJson(tree, 'packages/b/tsconfig.json', {
        compilerOptions: {
          composite: true,
        },
        references: [
          { path: './some/thing' },
          { path: './another/one' },
          // this is not a dependency and it's not git ignored, it would normally be pruned,
          // but it's included in `nx.sync.ignoredReferences`, so we don't prune it
          { path: '../c' },
        ],
        nx: {
          sync: {
            ignoredReferences: ['../c'],
          },
        },
      });
      tree.write('some-path/dir/tsconfig.json', '{}');
      tree.write('.gitignore', 'some-path/dir');

      await syncGenerator(tree);

      const rootTsconfig = readJson(tree, 'packages/b/tsconfig.json');
      // The dependency reference on "a" is added to the start of the array
      expect(rootTsconfig.references).toMatchInlineSnapshot(`
        [
          {
            "path": "../a",
          },
          {
            "path": "./some/thing",
          },
          {
            "path": "./another/one",
          },
          {
            "path": "../c",
          },
        ]
      `);
    });

    it('should collect transitive dependencies and sync project references to tsconfig.json files when NX_ENABLE_TS_SYNC_TRANSITIVE_DEPENDENCIES=true', async () => {
      process.env.NX_ENABLE_TS_SYNC_TRANSITIVE_DEPENDENCIES = 'true';
      // c => b => a
      // d => b => a
      //   => a
      // e => d => b => a
      addProject('c', ['b']);
      addProject('d', ['b', 'a']);
      addProject('e', ['d']);

      await syncGenerator(tree);

      expect(
        readJson(tree, 'packages/a/tsconfig.json').references
      ).toBeUndefined();
      expect(readJson(tree, 'packages/b/tsconfig.json').references)
        .toMatchInlineSnapshot(`
        [
          {
            "path": "../a",
          },
        ]
      `);
      expect(readJson(tree, 'packages/c/tsconfig.json').references)
        .toMatchInlineSnapshot(`
        [
          {
            "path": "../a",
          },
          {
            "path": "../b",
          },
        ]
      `);
      expect(readJson(tree, 'packages/d/tsconfig.json').references)
        .toMatchInlineSnapshot(`
        [
          {
            "path": "../a",
          },
          {
            "path": "../b",
          },
        ]
      `);
      expect(readJson(tree, 'packages/e/tsconfig.json').references)
        .toMatchInlineSnapshot(`
        [
          {
            "path": "../a",
          },
          {
            "path": "../b",
          },
          {
            "path": "../d",
          },
        ]
      `);

      delete process.env.NX_ENABLE_TS_SYNC_TRANSITIVE_DEPENDENCIES;
    });

    it('should leave comments outside of references untouched in the tsconfig.json when patching', async () => {
      addProject('foo', ['bar'], ['tsconfig.build.json']);
      addProject('bar', [], ['tsconfig.build.json']);

      tree.write(
        'packages/foo/tsconfig.build.json',
        `{
  // This is a top level comment
  "compilerOptions": {
    "composite": true,
    // This is a nested comment
    "target": "es5"
  },
  "references": []
}
`
      );

      await syncGenerator(tree);

      expect(tree.read('packages/foo/tsconfig.build.json', 'utf-8'))
        .toMatchInlineSnapshot(`
        "{
          // This is a top level comment
          "compilerOptions": {
            "composite": true,
            // This is a nested comment
            "target": "es5"
          },
          "references": [
            {
              "path": "../bar/tsconfig.build.json"
            }
          ]
        }
        "
      `);
    });

    it('should not add a reference if the dependency tsconfig.json does not have composite: true', async () => {
      addProject('foo', ['bar'], ['tsconfig.build.json']);
      addProject('bar', [], ['tsconfig.build.json']);

      // Delete composite from bar, causing it to not show up in the final tsconfig.json snapshots below
      writeJson(tree, 'packages/bar/tsconfig.json', {
        compilerOptions: {},
      });

      await syncGenerator(tree);

      expect(tree.read('tsconfig.json', 'utf-8')).toMatchInlineSnapshot(`
        "{
          "compilerOptions": {
            "composite": true
          },
          "references": [
            {
              "path": "./packages/a"
            },
            {
              "path": "./packages/b"
            },
            {
              "path": "./packages/foo"
            }
          ]
        }
        "
      `);

      expect(tree.read('packages/foo/tsconfig.json', 'utf-8'))
        .toMatchInlineSnapshot(`
        "{
          "compilerOptions": {
            "composite": true
          }
        }
        "
      `);
    });

    it('should read `composite` through `extends` separately for each dependency tsconfig', async () => {
      writeJson(tree, 'tsconfig.base.json', {
        compilerOptions: { composite: true },
      });
      addProject(
        'consumer',
        ['inherits', 'overrides', 'inherits-after-override'],
        ['tsconfig.lib.json']
      );
      addProject('inherits', [], ['tsconfig.lib.json']);
      addProject('overrides', [], ['tsconfig.lib.json']);
      addProject('inherits-after-override', [], ['tsconfig.lib.json']);
      writeJson(tree, 'packages/inherits/tsconfig.lib.json', {
        extends: '../../tsconfig.base.json',
      });
      writeJson(tree, 'packages/overrides/tsconfig.lib.json', {
        extends: '../../tsconfig.base.json',
        compilerOptions: { composite: false },
      });
      writeJson(tree, 'packages/inherits-after-override/tsconfig.lib.json', {
        extends: '../../tsconfig.base.json',
      });

      await syncGenerator(tree);

      expect(
        readJson(tree, 'packages/consumer/tsconfig.lib.json').references
      ).toStrictEqual([
        { path: '../inherits-after-override/tsconfig.lib.json' },
        { path: '../inherits/tsconfig.lib.json' },
      ]);
    });

    it('should not add a reference if dependent project is an implicit dependency', async () => {
      addProject('implicit-dep');
      addProjectWithImplicitDependencies('foo', ['implicit-dep']);

      await syncGenerator(tree);

      expect(tree.read('packages/foo/tsconfig.json', 'utf-8'))
        .toMatchInlineSnapshot(`
        "{
          "compilerOptions": {
            "composite": true
          }
        }
        "
      `);
    });

    it('should not add a reference if dependent project does not have a tsconfig files', async () => {
      addProject('foo', ['bar'], ['tsconfig.lib.json']);
      addProject('bar');
      tree.delete('packages/bar/tsconfig.json');

      await syncGenerator(tree);

      expect(tree.read('tsconfig.json', 'utf-8')).toMatchInlineSnapshot(`
        "{
          "compilerOptions": {
            "composite": true
          },
          "references": [
            {
              "path": "./packages/a"
            },
            {
              "path": "./packages/b"
            },
            {
              "path": "./packages/foo"
            }
          ]
        }
        "
      `);
      expect(tree.read('packages/foo/tsconfig.json', 'utf-8'))
        .toMatchInlineSnapshot(`
        "{
          "compilerOptions": {
            "composite": true
          }
        }
        "
      `);
      expect(tree.read('packages/foo/tsconfig.lib.json', 'utf-8'))
        .toMatchInlineSnapshot(`
        "{
          "compilerOptions": {
            "composite": true
          }
        }
        "
      `);
    });

    it('should detect and report duplicate references in project tsconfig files', async () => {
      updateJson(tree, 'packages/b/tsconfig.json', (json) => ({
        ...json,
        references: [
          { path: '../a' },
          { path: '../a' }, // duplicate
        ],
      }));

      const result = await syncGenerator(tree);

      expect((result as any).outOfSyncMessage).toBe(
        'Some TypeScript configuration files are missing project references to the projects they depend on, contain stale project references, or have duplicate project references.'
      );
      expect((result as any).outOfSyncDetails).toStrictEqual([
        'tsconfig.json:',
        '  - Missing references: packages/a/tsconfig.json, packages/b/tsconfig.json',
        'packages/b/tsconfig.json:',
        '  - Duplicate references: packages/a/tsconfig.json',
      ]);
      const { references } = readJson(tree, 'packages/b/tsconfig.json');
      expect(references).toStrictEqual([{ path: '../a' }]);
    });

    it('should detect duplicates in runtime tsconfig files', async () => {
      writeJson(tree, 'packages/a/tsconfig.lib.json', {
        compilerOptions: {
          composite: true,
        },
      });
      writeJson(tree, 'packages/b/tsconfig.lib.json', {
        compilerOptions: {
          composite: true,
        },
      });
      updateJson(tree, 'packages/b/tsconfig.lib.json', (json) => ({
        ...json,
        references: [
          { path: '../a/tsconfig.lib.json' },
          { path: '../a/tsconfig.lib.json' }, // duplicate
        ],
      }));

      const result = await syncGenerator(tree);

      expect((result as any).outOfSyncMessage).toBe(
        'Some TypeScript configuration files are missing project references to the projects they depend on, contain stale project references, or have duplicate project references.'
      );
      expect((result as any).outOfSyncDetails).toStrictEqual([
        'tsconfig.json:',
        '  - Missing references: packages/a/tsconfig.json, packages/b/tsconfig.json',
        'packages/b/tsconfig.lib.json:',
        '  - Duplicate references: packages/a/tsconfig.lib.json',
      ]);
      const { references } = readJson(tree, 'packages/b/tsconfig.lib.json');
      expect(references).toStrictEqual([{ path: '../a/tsconfig.lib.json' }]);
    });

    it('should handle mixed scenarios with duplicates, missing, and stale references', async () => {
      // Add a third project for more complex testing
      addProject('c', ['a']);
      // Setup complex scenario with duplicates, missing, and stale
      updateJson(tree, 'tsconfig.json', (json) => ({
        ...json,
        references: [
          { path: './packages/a' },
          { path: './packages/b' },
          { path: './packages/a' }, // duplicate
          { path: './packages/nonexistent' }, // stale
        ],
      }));

      const result = await syncGenerator(tree);

      expect((result as any).outOfSyncMessage).toBe(
        'Some TypeScript configuration files are missing project references to the projects they depend on, contain stale project references, or have duplicate project references.'
      );
      expect((result as any).outOfSyncDetails).toStrictEqual([
        'tsconfig.json:',
        '  - Missing references: packages/c/tsconfig.json',
        '  - Stale references: packages/nonexistent/tsconfig.json',
        '  - Duplicate references: packages/a/tsconfig.json',
        'packages/b/tsconfig.json:',
        '  - Missing references: packages/a/tsconfig.json',
        'packages/c/tsconfig.json:',
        '  - Missing references: packages/a/tsconfig.json',
      ]);
    });

    it('should normalize paths before detecting duplicates', async () => {
      // Setup duplicates with different path formats
      updateJson(tree, 'packages/b/tsconfig.json', (json) => ({
        ...json,
        references: [
          { path: '../a' },
          { path: '../a/tsconfig.json' },
          { path: './../../packages/a' }, // equivalent but different format
        ],
      }));

      const result = await syncGenerator(tree);

      expect((result as any).outOfSyncMessage).toBe(
        'Some TypeScript configuration files are missing project references to the projects they depend on, contain stale project references, or have duplicate project references.'
      );
      expect((result as any).outOfSyncDetails).toStrictEqual([
        'tsconfig.json:',
        '  - Missing references: packages/a/tsconfig.json, packages/b/tsconfig.json',
        'packages/b/tsconfig.json:',
        '  - Stale references: packages/a/tsconfig.json',
        '  - Duplicate references: packages/a/tsconfig.json',
      ]);
      const { references } = readJson(tree, 'packages/b/tsconfig.json');
      expect(references).toStrictEqual([{ path: '../a' }]);
    });

    describe('without custom sync generator options', () => {
      it.each`
        runtimeTsConfigFileName
        ${'tsconfig.app.json'}
        ${'tsconfig.lib.json'}
        ${'tsconfig.build.json'}
        ${'tsconfig.cjs.json'}
        ${'tsconfig.esm.json'}
        ${'tsconfig.runtime.json'}
      `(
        'should sync project references to $runtimeTsConfigFileName files',
        async ({ runtimeTsConfigFileName }) => {
          writeJson(tree, `packages/a/${runtimeTsConfigFileName}`, {
            compilerOptions: {
              composite: true,
            },
          });
          writeJson(tree, `packages/b/${runtimeTsConfigFileName}`, {
            compilerOptions: {
              composite: true,
            },
          });

          await syncGenerator(tree);

          expect(
            readJson(tree, `packages/b/${runtimeTsConfigFileName}`).references
          ).toEqual([{ path: `../a/${runtimeTsConfigFileName}` }]);
        }
      );

      it('should sync project references to multiple runtime tsconfig files', async () => {
        writeJson(tree, 'packages/a/tsconfig.lib.json', {
          compilerOptions: {
            composite: true,
          },
        });
        writeJson(tree, 'packages/b/tsconfig.cjs.json', {
          compilerOptions: {
            composite: true,
          },
        });
        writeJson(tree, 'packages/b/tsconfig.esm.json', {
          compilerOptions: {
            composite: true,
          },
        });

        await syncGenerator(tree);

        expect(readJson(tree, 'packages/b/tsconfig.cjs.json').references)
          .toMatchInlineSnapshot(`
          [
            {
              "path": "../a/tsconfig.lib.json",
            },
          ]
        `);
        expect(readJson(tree, 'packages/b/tsconfig.esm.json').references)
          .toMatchInlineSnapshot(`
          [
            {
              "path": "../a/tsconfig.lib.json",
            },
          ]
        `);
      });

      it('should sync project references to different runtime tsconfig files', async () => {
        writeJson(tree, 'packages/a/tsconfig.lib.json', {
          compilerOptions: {
            composite: true,
          },
        });
        writeJson(tree, 'packages/b/tsconfig.build.json', {
          compilerOptions: {
            composite: true,
          },
        });
        addProject('c', ['b'], ['tsconfig.cjs.json', 'tsconfig.esm.json']);
        addProject('d', ['b', 'a'], ['tsconfig.runtime.json']);
        addProject('e', ['c'], ['tsconfig.cjs.json', 'tsconfig.esm.json']);
        addProject('f', ['c'], ['tsconfig.runtime.json']);

        await syncGenerator(tree);

        // b
        expect(
          readJson(tree, 'packages/b/tsconfig.json').references
        ).toBeUndefined();
        expect(readJson(tree, 'packages/b/tsconfig.build.json').references)
          .toMatchInlineSnapshot(`
          [
            {
              "path": "../a/tsconfig.lib.json",
            },
          ]
        `);
        // c
        expect(
          readJson(tree, 'packages/c/tsconfig.json').references
        ).toBeUndefined();
        expect(readJson(tree, 'packages/c/tsconfig.cjs.json').references)
          .toMatchInlineSnapshot(`
          [
            {
              "path": "../b/tsconfig.build.json",
            },
          ]
        `);
        expect(readJson(tree, 'packages/c/tsconfig.esm.json').references)
          .toMatchInlineSnapshot(`
          [
            {
              "path": "../b/tsconfig.build.json",
            },
          ]
        `);
        // d
        expect(
          readJson(tree, 'packages/d/tsconfig.json').references
        ).toBeUndefined();
        expect(readJson(tree, 'packages/d/tsconfig.runtime.json').references)
          .toMatchInlineSnapshot(`
          [
            {
              "path": "../a/tsconfig.lib.json",
            },
            {
              "path": "../b/tsconfig.build.json",
            },
          ]
        `);
        // e
        expect(
          readJson(tree, 'packages/e/tsconfig.json').references
        ).toBeUndefined();
        expect(readJson(tree, 'packages/e/tsconfig.cjs.json').references)
          .toMatchInlineSnapshot(`
          [
            {
              "path": "../c/tsconfig.cjs.json",
            },
          ]
        `);
        expect(readJson(tree, 'packages/e/tsconfig.esm.json').references)
          .toMatchInlineSnapshot(`
          [
            {
              "path": "../c/tsconfig.esm.json",
            },
          ]
        `);
        // f
        expect(
          readJson(tree, 'packages/f/tsconfig.json').references
        ).toBeUndefined();
        // in the case of "c", it will reference the first runtime tsconfig file it finds because there's no `packages/c/tsconfig.runtime.json`
        expect(readJson(tree, 'packages/f/tsconfig.runtime.json').references)
          .toMatchInlineSnapshot(`
          [
            {
              "path": "../c/tsconfig.cjs.json",
            },
          ]
        `);
      });

      it.each`
        runtimeTsConfigFileName
        ${'tsconfig.app.json'}
        ${'tsconfig.lib.json'}
        ${'tsconfig.build.json'}
        ${'tsconfig.cjs.json'}
        ${'tsconfig.esm.json'}
        ${'tsconfig.runtime.json'}
      `(
        'should collect transitive dependencies and sync project references to $runtimeTsConfigFileName files when NX_ENABLE_TS_SYNC_TRANSITIVE_DEPENDENCIES=true',
        async ({ runtimeTsConfigFileName }) => {
          process.env.NX_ENABLE_TS_SYNC_TRANSITIVE_DEPENDENCIES = 'true';
          writeJson(tree, `packages/a/${runtimeTsConfigFileName}`, {
            compilerOptions: {
              composite: true,
            },
          });
          writeJson(tree, `packages/b/${runtimeTsConfigFileName}`, {
            compilerOptions: {
              composite: true,
            },
          });
          // c => b => a
          // d => b => a
          //   => a
          // e => d => b => a
          addProject('c', ['b'], [runtimeTsConfigFileName]);
          addProject('d', ['b', 'a'], [runtimeTsConfigFileName]);
          addProject('e', ['d'], [runtimeTsConfigFileName]);

          await syncGenerator(tree);

          expect(
            readJson(tree, 'packages/a/tsconfig.json').references
          ).toBeUndefined();
          expect(
            readJson(tree, `packages/a/${runtimeTsConfigFileName}`).references
          ).toBeUndefined();
          expect(
            readJson(tree, 'packages/b/tsconfig.json').references
          ).toBeUndefined();
          expect(
            readJson(tree, `packages/b/${runtimeTsConfigFileName}`).references
          ).toEqual([{ path: `../a/${runtimeTsConfigFileName}` }]);
          expect(
            readJson(tree, 'packages/c/tsconfig.json').references
          ).toBeUndefined();
          expect(
            readJson(tree, `packages/c/${runtimeTsConfigFileName}`).references
          ).toEqual([
            { path: `../a/${runtimeTsConfigFileName}` },
            { path: `../b/${runtimeTsConfigFileName}` },
          ]);
          expect(
            readJson(tree, 'packages/d/tsconfig.json').references
          ).toBeUndefined();
          expect(
            readJson(tree, `packages/d/${runtimeTsConfigFileName}`).references
          ).toEqual([
            { path: `../a/${runtimeTsConfigFileName}` },
            { path: `../b/${runtimeTsConfigFileName}` },
          ]);
          expect(
            readJson(tree, 'packages/e/tsconfig.json').references
          ).toBeUndefined();
          expect(
            readJson(tree, `packages/e/${runtimeTsConfigFileName}`).references
          ).toEqual([
            { path: `../a/${runtimeTsConfigFileName}` },
            { path: `../b/${runtimeTsConfigFileName}` },
            { path: `../d/${runtimeTsConfigFileName}` },
          ]);
          delete process.env.NX_ENABLE_TS_SYNC_TRANSITIVE_DEPENDENCIES;
        }
      );

      it('should not make changes to non-default runtime tsconfig files', async () => {
        writeJson(tree, 'packages/a/tsconfig.lib.json', {
          compilerOptions: {
            composite: true,
          },
        });
        writeJson(tree, 'packages/a/tsconfig.custom.json', {
          compilerOptions: {
            composite: true,
          },
        });
        writeJson(tree, 'packages/a/tsconfig.spec.json', {
          compilerOptions: {
            composite: true,
          },
        });
        // default runtime tsconfig that should be updated
        writeJson(tree, 'packages/b/tsconfig.lib.json', {
          compilerOptions: {
            composite: true,
          },
        });
        // non-default runtime tsconfig files that should not be updated
        writeJson(tree, 'packages/b/tsconfig.custom.json', {
          compilerOptions: {
            composite: true,
          },
        });
        writeJson(tree, 'packages/b/tsconfig.spec.json', {
          compilerOptions: {
            composite: true,
          },
        });

        await syncGenerator(tree);

        // assert that tsconfig.json is untouched and tsconfig.lib.json was updated
        expect(
          readJson(tree, 'packages/b/tsconfig.json').references
        ).toBeUndefined();
        expect(readJson(tree, 'packages/b/tsconfig.lib.json').references)
          .toMatchInlineSnapshot(`
          [
            {
              "path": "../a/tsconfig.lib.json",
            },
          ]
        `);
        // assert that tsconfig.lib.json and tsconfig.spec.json files have not been updated
        expect(readJson(tree, 'packages/b/tsconfig.custom.json')).toStrictEqual(
          {
            compilerOptions: {
              composite: true,
            },
          }
        );
        expect(readJson(tree, 'packages/b/tsconfig.spec.json')).toStrictEqual({
          compilerOptions: {
            composite: true,
          },
        });
      });
    });

    describe('with custom sync generator options', () => {
      it('should sync project references to configured tsconfig.custom.json files', async () => {
        const nxJson = readNxJsonOrThrow(tree);
        nxJson.sync = {
          generatorOptions: {
            '@nx/js:typescript-sync': {
              runtimeTsConfigFileNames: ['tsconfig.custom.json'],
            },
          },
        };
        updateNxJson(tree, nxJson);
        writeJson(tree, 'packages/a/tsconfig.custom.json', {
          compilerOptions: {
            composite: true,
          },
        });
        writeJson(tree, 'packages/b/tsconfig.custom.json', {
          compilerOptions: {
            composite: true,
          },
        });

        await syncGenerator(tree);

        expect(
          readJson(tree, 'packages/b/tsconfig.json').references
        ).toBeUndefined();
        expect(readJson(tree, 'packages/b/tsconfig.custom.json').references)
          .toMatchInlineSnapshot(`
                  [
                    {
                      "path": "../a/tsconfig.custom.json",
                    },
                  ]
              `);
      });

      it('should sync project references to multiple configured runtime tsconfig files', async () => {
        const nxJson = readNxJsonOrThrow(tree);
        nxJson.sync = {
          generatorOptions: {
            '@nx/js:typescript-sync': {
              runtimeTsConfigFileNames: [
                'tsconfig.custom.json',
                'tsconfig.custom-cjs.json',
                'tsconfig.custom-esm.json',
              ],
            },
          },
        };
        updateNxJson(tree, nxJson);
        writeJson(tree, 'packages/a/tsconfig.custom.json', {
          compilerOptions: {
            composite: true,
          },
        });
        writeJson(tree, 'packages/b/tsconfig.custom-cjs.json', {
          compilerOptions: {
            composite: true,
          },
        });
        writeJson(tree, 'packages/b/tsconfig.custom-esm.json', {
          compilerOptions: {
            composite: true,
          },
        });

        await syncGenerator(tree);

        expect(
          readJson(tree, 'packages/b/tsconfig.json').references
        ).toBeUndefined();
        expect(readJson(tree, 'packages/b/tsconfig.custom-cjs.json').references)
          .toMatchInlineSnapshot(`
          [
            {
              "path": "../a/tsconfig.custom.json",
            },
          ]
        `);
        expect(readJson(tree, 'packages/b/tsconfig.custom-esm.json').references)
          .toMatchInlineSnapshot(`
          [
            {
              "path": "../a/tsconfig.custom.json",
            },
          ]
        `);
      });

      it('should sync project references to different configured runtime tsconfig files', async () => {
        const nxJson = readNxJsonOrThrow(tree);
        nxJson.sync = {
          generatorOptions: {
            '@nx/js:typescript-sync': {
              runtimeTsConfigFileNames: [
                'tsconfig.custom.json',
                'tsconfig.custom-build.json',
                'tsconfig.custom-cjs.json',
                'tsconfig.custom-esm.json',
                'tsconfig.custom-runtime.json',
              ],
            },
          },
        };
        updateNxJson(tree, nxJson);
        writeJson(tree, 'packages/a/tsconfig.custom.json', {
          compilerOptions: {
            composite: true,
          },
        });
        writeJson(tree, 'packages/b/tsconfig.custom-build.json', {
          compilerOptions: {
            composite: true,
          },
        });
        addProject(
          'c',
          ['b'],
          ['tsconfig.custom-cjs.json', 'tsconfig.custom-esm.json']
        );
        addProject('d', ['b', 'a'], ['tsconfig.custom-runtime.json']);
        addProject(
          'e',
          ['c'],
          ['tsconfig.custom-cjs.json', 'tsconfig.custom-esm.json']
        );
        addProject('f', ['c'], ['tsconfig.custom-runtime.json']);

        await syncGenerator(tree);

        // b
        expect(
          readJson(tree, 'packages/b/tsconfig.json').references
        ).toBeUndefined();
        expect(
          readJson(tree, 'packages/b/tsconfig.custom-build.json').references
        ).toMatchInlineSnapshot(`
          [
            {
              "path": "../a/tsconfig.custom.json",
            },
          ]
        `);
        // c
        expect(
          readJson(tree, 'packages/c/tsconfig.json').references
        ).toBeUndefined();
        expect(readJson(tree, 'packages/c/tsconfig.custom-cjs.json').references)
          .toMatchInlineSnapshot(`
          [
            {
              "path": "../b/tsconfig.custom-build.json",
            },
          ]
        `);
        expect(readJson(tree, 'packages/c/tsconfig.custom-esm.json').references)
          .toMatchInlineSnapshot(`
          [
            {
              "path": "../b/tsconfig.custom-build.json",
            },
          ]
        `);
        // d
        expect(
          readJson(tree, 'packages/d/tsconfig.json').references
        ).toBeUndefined();
        expect(
          readJson(tree, 'packages/d/tsconfig.custom-runtime.json').references
        ).toMatchInlineSnapshot(`
          [
            {
              "path": "../a/tsconfig.custom.json",
            },
            {
              "path": "../b/tsconfig.custom-build.json",
            },
          ]
        `);
        // e
        expect(
          readJson(tree, 'packages/e/tsconfig.json').references
        ).toBeUndefined();
        expect(readJson(tree, 'packages/e/tsconfig.custom-cjs.json').references)
          .toMatchInlineSnapshot(`
          [
            {
              "path": "../c/tsconfig.custom-cjs.json",
            },
          ]
        `);
        expect(readJson(tree, 'packages/e/tsconfig.custom-esm.json').references)
          .toMatchInlineSnapshot(`
          [
            {
              "path": "../c/tsconfig.custom-esm.json",
            },
          ]
        `);
        // f
        expect(
          readJson(tree, 'packages/f/tsconfig.json').references
        ).toBeUndefined();
        // in the case of "c", it will reference the first runtime tsconfig file it finds because there's no `packages/c/tsconfig.runtime.json`
        expect(
          readJson(tree, 'packages/f/tsconfig.custom-runtime.json').references
        ).toMatchInlineSnapshot(`
          [
            {
              "path": "../c/tsconfig.custom-cjs.json",
            },
          ]
        `);
      });

      it('should collect transitive dependencies and sync project references to configured tsconfig.custom.json files', async () => {
        const nxJson = readNxJsonOrThrow(tree);
        nxJson.sync = {
          generatorOptions: {
            '@nx/js:typescript-sync': {
              runtimeTsConfigFileNames: ['tsconfig.custom.json'],
            },
          },
        };
        updateNxJson(tree, nxJson);
        writeJson(tree, 'packages/a/tsconfig.custom.json', {
          compilerOptions: {
            composite: true,
          },
        });
        writeJson(tree, 'packages/b/tsconfig.custom.json', {
          compilerOptions: {
            composite: true,
          },
        });
        // c => b => a
        // d => b => a
        //   => a
        // e => d => b => a
        addProject('c', ['b'], ['tsconfig.custom.json']);
        addProject('d', ['b', 'a'], ['tsconfig.custom.json']);
        addProject('e', ['d'], ['tsconfig.custom.json']);

        await syncGenerator(tree);

        expect(
          readJson(tree, 'packages/a/tsconfig.json').references
        ).toBeUndefined();
        expect(
          readJson(tree, 'packages/a/tsconfig.custom.json').references
        ).toBeUndefined();
        expect(
          readJson(tree, 'packages/b/tsconfig.json').references
        ).toBeUndefined();
        expect(readJson(tree, 'packages/b/tsconfig.custom.json').references)
          .toMatchInlineSnapshot(`
          [
            {
              "path": "../a/tsconfig.custom.json",
            },
          ]
        `);
        expect(
          readJson(tree, 'packages/c/tsconfig.json').references
        ).toBeUndefined();
        expect(readJson(tree, 'packages/c/tsconfig.custom.json').references)
          .toMatchInlineSnapshot(`
          [
            {
              "path": "../b/tsconfig.custom.json",
            },
          ]
        `);
        expect(
          readJson(tree, 'packages/d/tsconfig.json').references
        ).toBeUndefined();
        expect(readJson(tree, 'packages/d/tsconfig.custom.json').references)
          .toMatchInlineSnapshot(`
          [
            {
              "path": "../a/tsconfig.custom.json",
            },
            {
              "path": "../b/tsconfig.custom.json",
            },
          ]
        `);
        expect(
          readJson(tree, 'packages/e/tsconfig.json').references
        ).toBeUndefined();
        expect(readJson(tree, 'packages/e/tsconfig.custom.json').references)
          .toMatchInlineSnapshot(`
          [
            {
              "path": "../d/tsconfig.custom.json",
            },
          ]
        `);
      });

      it('should not make changes to tsconfig files not configured as runtime', async () => {
        const nxJson = readNxJsonOrThrow(tree);
        nxJson.sync = {
          generatorOptions: {
            '@nx/js:typescript-sync': {
              runtimeTsConfigFileNames: ['tsconfig.custom.json'],
            },
          },
        };
        updateNxJson(tree, nxJson);
        writeJson(tree, 'packages/a/tsconfig.custom.json', {
          compilerOptions: {
            composite: true,
          },
        });
        writeJson(tree, 'packages/a/tsconfig.lib.json', {
          compilerOptions: {
            composite: true,
          },
        });
        writeJson(tree, 'packages/a/tsconfig.spec.json', {
          compilerOptions: {
            composite: true,
          },
        });
        // non-default runtime tsconfig that should be updated because is in the configured list
        writeJson(tree, 'packages/b/tsconfig.custom.json', {
          compilerOptions: {
            composite: true,
          },
        });
        // default runtime tsconfig that shouldn't be updated because is not in the configured list
        writeJson(tree, 'packages/b/tsconfig.lib.json', {
          compilerOptions: {
            composite: true,
          },
        });
        writeJson(tree, 'packages/b/tsconfig.spec.json', {
          compilerOptions: {
            composite: true,
          },
        });

        await syncGenerator(tree);

        // assert that tsconfig.json is untouched and tsconfig.custom.json was updated
        expect(
          readJson(tree, 'packages/b/tsconfig.json').references
        ).toBeUndefined();
        expect(readJson(tree, 'packages/b/tsconfig.custom.json').references)
          .toMatchInlineSnapshot(`
          [
            {
              "path": "../a/tsconfig.custom.json",
            },
          ]
        `);
        // assert that tsconfig.lib.json and tsconfig.spec.json files have not been updated
        expect(readJson(tree, 'packages/b/tsconfig.lib.json')).toStrictEqual({
          compilerOptions: {
            composite: true,
          },
        });
        expect(readJson(tree, 'packages/b/tsconfig.spec.json')).toStrictEqual({
          compilerOptions: {
            composite: true,
          },
        });
      });
    });
  });
});

describe('syncGenerator() with a package extends', () => {
  let root: string;
  let originalCwd: string;

  beforeEach(() => {
    originalCwd = process.cwd();
    root = realpathSync(mkdtempSync(join(tmpdir(), 'typescript-sync-')));

    // b => a, both extend a shared config by package name, and `composite`
    // is only set in that shared config. The package is linked into each
    // project's node_modules, as pnpm does.
    const tree = new FsTree(root, false);
    writeJson(tree, 'nx.json', {});
    writeJson(tree, 'tsconfig.json', {
      files: [],
      references: [{ path: './packages/a' }, { path: './packages/b' }],
    });
    writeJson(tree, 'packages/configs/package.json', {
      name: '@repro/configs',
      version: '0.0.0',
    });
    writeJson(tree, 'packages/configs/tsconfig.base.json', {
      compilerOptions: { composite: true },
    });
    for (const name of ['a', 'b']) {
      writeJson(tree, `packages/${name}/package.json`, {
        name: `@repro/${name}`,
        version: '0.0.0',
      });
      writeJson(tree, `packages/${name}/tsconfig.json`, {
        extends: '@repro/configs/tsconfig.base.json',
        references: name === 'b' ? [{ path: '../a' }] : undefined,
      });
      mkdirSync(join(root, 'packages', name, 'node_modules/@repro'), {
        recursive: true,
      });
      symlinkSync(
        join(root, 'packages/configs'),
        join(root, 'packages', name, 'node_modules/@repro/configs'),
        'junction'
      );
    }

    flushChanges(root, tree.listChanges());

    projectGraph = {
      nodes: {
        a: { name: 'a', type: 'lib', data: { root: 'packages/a' } },
        b: { name: 'b', type: 'lib', data: { root: 'packages/b' } },
        configs: {
          name: 'configs',
          type: 'lib',
          data: { root: 'packages/configs' },
        },
      },
      dependencies: {
        a: [],
        b: [{ type: 'static', source: 'b', target: 'a' }],
        configs: [],
      },
    };
  });

  afterEach(() => {
    process.chdir(originalCwd);
    rmSync(root, { recursive: true, force: true });
  });

  it.each(['.', 'packages/b', 'packages/configs'])(
    'should keep valid references when run from %s',
    async (cwd) => {
      process.chdir(join(root, cwd));
      const tree = new FsTree(root, false);

      const result = await syncGenerator(tree);

      expect(result).toBeUndefined();
      expect(tree.listChanges()).toEqual([]);
      expect(readJson(tree, 'packages/b/tsconfig.json').references).toEqual([
        { path: '../a' },
      ]);
    }
  );
});

describe('toWorkspaceRelativePath()', () => {
  it('maps an absolute path inside the workspace to a workspace-relative path', () => {
    expect(
      toWorkspaceRelativePath('/repo', '/repo/packages/a/tsconfig.json')
    ).toBe('packages/a/tsconfig.json');
    expect(toWorkspaceRelativePath('/repo', '/repo')).toBe('.');
  });

  it('maps Windows paths that TypeScript normalized to forward slashes', () => {
    expect(
      toWorkspaceRelativePath('C:\\repo', 'C:/repo/packages/a/tsconfig.json')
    ).toBe('packages/a/tsconfig.json');
    expect(
      toWorkspaceRelativePath(
        'C:\\Users\\runner\\repo',
        'C:\\Users\\runner\\repo\\packages\\a\\tsconfig.json'
      )
    ).toBe('packages/a/tsconfig.json');
  });

  it('ignores casing differences in Windows paths', () => {
    expect(
      toWorkspaceRelativePath(
        'c:\\users\\dev\\repo',
        'C:/Users/dev/repo/packages/a/tsconfig.json'
      )
    ).toBe('packages/a/tsconfig.json');
  });

  it('maps UNC paths', () => {
    expect(
      toWorkspaceRelativePath(
        '\\\\\\\\server\\share\\repo',
        '//server/share/repo/packages/a/tsconfig.json'
      )
    ).toBe('packages/a/tsconfig.json');
  });

  it('leaves relative paths and paths outside the workspace unchanged', () => {
    expect(toWorkspaceRelativePath('/repo', 'packages/a/tsconfig.json')).toBe(
      'packages/a/tsconfig.json'
    );
    expect(
      toWorkspaceRelativePath('/repo', 'node_modules/@repro/configs/base.json')
    ).toBe('node_modules/@repro/configs/base.json');
    expect(toWorkspaceRelativePath('/repo', '/repo-other/tsconfig.json')).toBe(
      '/repo-other/tsconfig.json'
    );
    expect(toWorkspaceRelativePath('C:\\repo', 'D:/repo/tsconfig.json')).toBe(
      'D:/repo/tsconfig.json'
    );
  });
});
