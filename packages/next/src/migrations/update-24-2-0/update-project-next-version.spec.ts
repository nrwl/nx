import { readJson, type Tree, writeJson } from '@nx/devkit';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import update from './update-project-next-version';

describe('update-project-next-version migration', () => {
  let tree: Tree;

  beforeEach(() => {
    tree = createTreeWithEmptyWorkspace();
  });

  function writeNextVersion(
    path: string,
    version: string,
    section = 'dependencies'
  ) {
    writeJson(tree, path, { name: path, [section]: { next: version } });
  }

  it.each(['~16.4.1', '16.4.5', '^16.0.0', '>=16.4.0 <17.0.0', '~16.5.1'])(
    'should raise %s to ~16.5.2',
    async (version) => {
      writeNextVersion('apps/app1/package.json', version);

      await update(tree);

      expect(readJson(tree, 'apps/app1/package.json').dependencies.next).toBe(
        '~16.5.2'
      );
    }
  );

  it.each(['~15.5.28', '15.5.29', '^15.0.0', '~15.4.0'])(
    'should raise %s to ~15.5.31',
    async (version) => {
      writeNextVersion('apps/app1/package.json', version);

      await update(tree);

      expect(readJson(tree, 'apps/app1/package.json').dependencies.next).toBe(
        '~15.5.31'
      );
    }
  );

  it('should update devDependencies', async () => {
    writeNextVersion('libs/lib1/package.json', '~16.4.1', 'devDependencies');

    await update(tree);

    expect(readJson(tree, 'libs/lib1/package.json').devDependencies.next).toBe(
      '~16.5.2'
    );
  });

  it.each([
    '~16.5.2',
    '16.5.3',
    '16.6.0-canary.28',
    '~15.5.31',
    '15.6.0-canary.3',
    '~14.2.35',
    'catalog:',
    'workspace:*',
    'latest',
  ])('should leave %s unchanged', async (version) => {
    writeNextVersion('apps/app1/package.json', version);
    const originalContent = tree.read('apps/app1/package.json', 'utf-8');

    await update(tree);

    expect(tree.read('apps/app1/package.json', 'utf-8')).toEqual(
      originalContent
    );
  });

  it.each([
    '>=15.0.0',
    '^15.0.0 || ^16.0.0',
    '^14.0.0 || ^15.0.0',
    '>=16.0.0',
    '*',
  ])(
    'should leave %s unchanged and report it, since it spans majors',
    async (version) => {
      writeNextVersion('apps/app1/package.json', version);
      const originalContent = tree.read('apps/app1/package.json', 'utf-8');

      const result = await update(tree);

      expect(tree.read('apps/app1/package.json', 'utf-8')).toEqual(
        originalContent
      );
      expect(result?.nextSteps).toEqual([
        expect.stringContaining('spans more than one major version'),
      ]);
      expect(result?.nextSteps[0]).toContain('apps/app1/package.json');
      expect(result?.agentContext).toEqual(result?.nextSteps);
    }
  );

  it.each(['>=16.5.2', '^16.5.2 || ^17.0.0', '>=17.0.0'])(
    'should not report %s, which spans majors but allows no unpatched release',
    async (version) => {
      writeNextVersion('apps/app1/package.json', version);
      const originalContent = tree.read('apps/app1/package.json', 'utf-8');

      expect(await update(tree)).toBeUndefined();
      expect(tree.read('apps/app1/package.json', 'utf-8')).toEqual(
        originalContent
      );
    }
  );

  it('should leave the root package.json unchanged', async () => {
    writeNextVersion('package.json', '~16.4.1');

    await update(tree);

    expect(readJson(tree, 'package.json').dependencies.next).toBe('~16.4.1');
  });

  it('should leave other dependencies and fields unchanged', async () => {
    writeJson(tree, 'apps/app1/package.json', {
      name: '@acme/app1',
      nx: { sourceRoot: 'apps/app1/src' },
      dependencies: { next: '~16.4.1', react: '^19.0.0' },
    });

    await update(tree);

    expect(tree.read('apps/app1/package.json', 'utf-8')).toMatchInlineSnapshot(`
      "{
        "name": "@acme/app1",
        "dependencies": {
          "next": "~16.5.2",
          "react": "^19.0.0"
        },
        "nx": {
          "sourceRoot": "apps/app1/src"
        }
      }
      "
    `);
  });

  it('should be a no-op when run twice', async () => {
    writeNextVersion('apps/app1/package.json', '~16.4.1');
    await update(tree);
    const afterFirstRun = tree.read('apps/app1/package.json', 'utf-8');
    expect(afterFirstRun).not.toBeNull();

    expect(await update(tree)).toBeUndefined();

    expect(tree.read('apps/app1/package.json', 'utf-8')).toEqual(afterFirstRun);
  });

  it('should list the updated files and ask for an install', async () => {
    writeNextVersion('apps/app1/package.json', '~16.4.1');
    writeNextVersion('apps/app2/package.json', '~15.5.28');
    writeNextVersion('apps/app3/package.json', '~16.5.2');

    const result = await update(tree);

    expect(result?.nextSteps).toMatchInlineSnapshot(`
      [
        "Updated "next" in these package.json files. Run your package manager's install command so the lock file and node_modules pick up the patched release: apps/app1/package.json, apps/app2/package.json",
      ]
    `);
    expect(result?.agentContext).toEqual(result?.nextSteps);
  });

  it('should skip and report a package.json it cannot parse', async () => {
    tree.write('apps/broken/package.json', '{ "dependencies": { "next": ');
    writeNextVersion('apps/app1/package.json', '~16.4.1');

    const result = await update(tree);

    expect(readJson(tree, 'apps/app1/package.json').dependencies.next).toBe(
      '~16.5.2'
    );
    expect(result?.nextSteps).toContainEqual(
      expect.stringContaining('Could not parse')
    );
    expect(result?.nextSteps.at(-1)).toContain('apps/broken/package.json');
    expect(result?.agentContext).toEqual(result?.nextSteps);
  });

  it('should return nothing when no file needs attention', async () => {
    writeNextVersion('apps/app1/package.json', '~16.5.2');

    expect(await update(tree)).toBeUndefined();
  });
});
