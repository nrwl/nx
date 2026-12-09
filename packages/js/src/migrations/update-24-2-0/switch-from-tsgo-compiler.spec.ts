import {
  readJson,
  readNxJson,
  updateNxJson,
  writeJson,
  type Tree,
} from '@nx/devkit';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import { createRequire } from 'node:module';
import update from './switch-from-tsgo-compiler';

const { load }: { load: (content: string) => unknown } =
  createRequire(__filename)('@zkochan/js-yaml');

const packageManager = vi.hoisted(() => ({ current: 'npm' }));
vi.mock('nx/src/utils/package-manager', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  detectPackageManager: () => packageManager.current,
}));

const TYPESCRIPT_6 = 'npm:@typescript/typescript6@^6.0.2';
const TYPESCRIPT_7 = 'npm:typescript@^7.0.2';

describe('switch-from-tsgo-compiler migration', () => {
  let tree: Tree;

  beforeEach(() => {
    tree = createTreeWithEmptyWorkspace();
    setPackageManager('npm');
    setPlugins([
      '@nx/js/typescript',
      { plugin: '@nx/js/typescript', options: { compiler: 'tsgo' } },
      { plugin: '@nx/vite/plugin', options: { compiler: 'tsgo' } },
    ]);
  });

  function setPackageManager(name: 'npm' | 'pnpm') {
    packageManager.current = name;
  }

  function setPlugins(plugins: any[]) {
    const nxJson = readNxJson(tree)!;
    nxJson.plugins = plugins;
    updateNxJson(tree, nxJson);
  }

  function installPeerDependent(
    peer = 'npm:typescript@>=7.1.0-dev.20261009.1 || >=7.1.0-beta <7.1.0-dev'
  ) {
    writeJson(
      tree,
      'node_modules/@typescript-eslint/typescript-estree/package.json',
      {
        name: '@typescript-eslint/typescript-estree',
        version: '8.74.0',
        peerDependencies: { '@typescript/native': peer },
      }
    );
  }

  it('should install TypeScript 7 next to TypeScript 6 in an npm workspace', async () => {
    writeJson(tree, 'package.json', {
      name: 'root',
      workspaces: ['packages/*'],
      devDependencies: {
        typescript: '~6.0.3',
        '@typescript/native-preview': '7.0.0-dev.20260707.2',
      },
      overrides: { typescript: '6.0.3' },
    });
    writeJson(tree, 'packages/a/package.json', {
      name: 'a',
      devDependencies: { typescript: '^6.0.0' },
    });
    writeJson(tree, 'packages/b/package.json', {
      name: 'b',
      peerDependencies: { typescript: '^5.8.0 || ^6.0.0' },
    });
    writeJson(tree, 'packages/c/package.json', {
      name: 'c',
      devDependencies: { typescript: '~5.9.2' },
    });
    const nxJsonBefore = tree.read('nx.json', 'utf-8');

    const result = await update(tree);

    expect(readJson(tree, 'package.json')).toEqual({
      name: 'root',
      workspaces: ['packages/*'],
      devDependencies: {
        '@typescript/native': TYPESCRIPT_7,
        '@typescript/native-preview': '7.0.0-dev.20260707.2',
        typescript: TYPESCRIPT_6,
      },
      overrides: { typescript: TYPESCRIPT_6 },
    });
    expect(readJson(tree, 'packages/a/package.json').devDependencies).toEqual({
      typescript: TYPESCRIPT_6,
    });
    expect(readJson(tree, 'packages/b/package.json')).toEqual({
      name: 'b',
      peerDependencies: { typescript: '^5.8.0 || ^6.0.0' },
    });
    expect(readJson(tree, 'packages/c/package.json').devDependencies).toEqual({
      typescript: '~5.9.2',
    });
    expect(tree.read('nx.json', 'utf-8')).toBe(nxJsonBefore);
    const installed = expect.stringContaining(
      'The migration updated the TypeScript dependency declarations in package.json, packages/a/package.json to install TypeScript 7 next to TypeScript 6.'
    );
    expect(result).toEqual({
      nextSteps: [
        installed,
        expect.stringContaining(
          'Remove the option once the typecheck and build tasks of every project run `tsc` from TypeScript 7'
        ),
      ],
      agentContext: [
        "nx.json sets `compiler: 'tsgo'` on the @nx/js/typescript registrations at these indexes of `plugins`: 1.",
        installed,
      ],
    });
  });

  it('should rewrite the catalog entry and cover peer-only packages in a pnpm workspace', async () => {
    setPackageManager('pnpm');
    tree.write(
      'pnpm-workspace.yaml',
      `packages:
  - packages/*
  - '!packages/excluded'
catalog:
  typescript: ~6.0.3
overrides:
  typescript: 6.0.3
`
    );
    writeJson(tree, 'package.json', {
      name: 'root',
      devDependencies: {
        typescript: 'catalog:',
        '@typescript-eslint/typescript-estree': '8.74.0',
      },
    });
    installPeerDependent();
    writeJson(tree, 'packages/a/package.json', {
      name: 'a',
      devDependencies: { typescript: 'catalog:' },
    });
    writeJson(tree, 'packages/b/package.json', {
      name: 'b',
      peerDependencies: { typescript: '^5.8.0 || ^6.0.0' },
    });
    writeJson(tree, 'packages/c/package.json', { name: 'c' });
    writeJson(tree, 'packages/excluded/package.json', {
      name: 'excluded',
      devDependencies: { typescript: '~6.0.3' },
    });

    const result = await update(tree);

    expect(readJson(tree, 'packages/c/package.json')).toEqual({ name: 'c' });
    expect(
      readJson(tree, 'packages/excluded/package.json').devDependencies
    ).toEqual({ typescript: '~6.0.3' });
    const workspaceYaml = load(tree.read('pnpm-workspace.yaml', 'utf-8')!) as {
      catalog: unknown;
      overrides: unknown;
    };
    expect(workspaceYaml.catalog).toEqual({ typescript: TYPESCRIPT_6 });
    expect(workspaceYaml.overrides).toEqual({ typescript: '6.0.3' });
    expect(readJson(tree, 'package.json').devDependencies).toEqual({
      typescript: 'catalog:',
      '@typescript-eslint/typescript-estree': '8.74.0',
      '@typescript/native': TYPESCRIPT_7,
    });
    expect(readJson(tree, 'packages/a/package.json').devDependencies).toEqual({
      typescript: 'catalog:',
    });
    expect(readJson(tree, 'packages/b/package.json').devDependencies).toEqual({
      typescript: 'catalog:',
    });
    const override = expect.stringContaining(
      'The `overrides` of pnpm-workspace.yaml pin "typescript"'
    );
    expect(result.nextSteps).toContainEqual(override);
    expect(result.agentContext).toContainEqual(override);
  });

  it.each([
    [
      'the object form',
      { typescript: { '.': '~6.0.3' } },
      { typescript: { '.': TYPESCRIPT_6 } },
    ],
    [
      'a version selector',
      { 'typescript@^6': '~6.0.3' },
      { 'typescript@^6': TYPESCRIPT_6 },
    ],
  ])(
    'should rewrite a TypeScript 6 override given as %s',
    async (_, overrides, expected) => {
      writeJson(tree, 'package.json', {
        devDependencies: { typescript: '~6.0.3' },
        overrides,
      });

      await update(tree);

      expect(readJson(tree, 'package.json').overrides).toEqual(expected);
    }
  );

  it.each<[string, 'npm' | 'pnpm', () => void, string]>([
    [
      'the root is on TypeScript 5',
      'npm',
      () =>
        writeJson(tree, 'package.json', {
          devDependencies: { typescript: '~5.9.2' },
        }),
      'the root package.json declares "typescript" as "~5.9.2"',
    ],
    [
      'the alias name is taken',
      'npm',
      () =>
        writeJson(tree, 'package.json', {
          devDependencies: {
            typescript: '~6.0.3',
            '@typescript/native': '1.0.0',
          },
        }),
      'The root package.json declares "@typescript/native" as "1.0.0"',
    ],
    [
      'npm would fail on a peer dependency',
      'npm',
      () => {
        writeJson(tree, 'package.json', {
          devDependencies: {
            typescript: '~6.0.3',
            '@typescript-eslint/typescript-estree': '8.74.0',
          },
        });
        installPeerDependent();
      },
      '@typescript-eslint/typescript-estree declares a peer dependency on "@typescript/native" that TypeScript ^7.0.2 may not satisfy, and npm fails the install',
    ],
    [
      'pnpm with strict peer dependencies would fail on a peer dependency',
      'pnpm',
      () => {
        tree.write(
          'pnpm-workspace.yaml',
          'strictPeerDependencies: true # keep peers consistent\n'
        );
        writeJson(tree, 'package.json', {
          devDependencies: {
            typescript: '~6.0.3',
            '@typescript-eslint/typescript-estree': '8.74.0',
          },
        });
        installPeerDependent();
      },
      'and pnpm fails the install',
    ],
  ])(
    'should change nothing and skip the AI step when %s',
    async (_, packageManager, arrange, reason) => {
      setPackageManager(packageManager);
      arrange();
      const before = tree.read('package.json', 'utf-8');

      const result = await update(tree);

      expect(tree.read('package.json', 'utf-8')).toBe(before);
      expect(result).toEqual({
        nextSteps: [expect.stringContaining(reason)],
        skipAgentic: true,
      });
    }
  );

  it.each(['^7.0.0', TYPESCRIPT_7])(
    'should install TypeScript 7 when a peer dependency accepts %s',
    async (peer) => {
      writeJson(tree, 'package.json', {
        devDependencies: {
          typescript: '~6.0.3',
          '@typescript-eslint/typescript-estree': '8.74.0',
        },
      });
      installPeerDependent(peer);

      const result = await update(tree);

      expect(readJson(tree, 'package.json').devDependencies).toEqual({
        '@typescript-eslint/typescript-estree': '8.74.0',
        '@typescript/native': TYPESCRIPT_7,
        typescript: TYPESCRIPT_6,
      });
      expect(result.agentContext).toBeDefined();
    }
  );

  it('should ask for an install and skip the AI step when only workspace packages change', async () => {
    writeJson(tree, 'package.json', {
      workspaces: ['packages/*'],
      devDependencies: {
        typescript: TYPESCRIPT_6,
        '@typescript/native': TYPESCRIPT_7,
      },
    });
    writeJson(tree, 'packages/a/package.json', {
      name: 'a',
      devDependencies: { typescript: '~6.0.3' },
    });
    const rootBefore = tree.read('package.json', 'utf-8');

    const result = await update(tree);

    expect(tree.read('package.json', 'utf-8')).toBe(rootBefore);
    expect(readJson(tree, 'packages/a/package.json').devDependencies).toEqual({
      typescript: TYPESCRIPT_6,
    });
    expect(result).toEqual({
      nextSteps: [
        expect.stringContaining(
          'updated the TypeScript dependency declarations in packages/a/package.json'
        ),
        expect.stringContaining("Run your package manager's install"),
      ],
      skipAgentic: true,
    });
  });

  it('should leave an existing side-by-side install alone and hand the switch to the AI step', async () => {
    writeJson(tree, 'package.json', {
      devDependencies: {
        typescript: TYPESCRIPT_6,
        '@typescript/native': TYPESCRIPT_7,
      },
    });
    const before = tree.read('package.json', 'utf-8');

    const result = await update(tree);

    expect(tree.read('package.json', 'utf-8')).toBe(before);
    expect(result).toEqual({
      nextSteps: [expect.stringContaining('Remove the option once')],
      agentContext: [expect.stringContaining('at these indexes of `plugins`')],
    });
  });

  it('should report a workspace package.json it cannot parse', async () => {
    writeJson(tree, 'package.json', {
      workspaces: ['packages/*'],
      devDependencies: { typescript: '~6.0.3' },
    });
    tree.write('packages/a/package.json', '{ "name": ');

    const result = await update(tree);

    expect(readJson(tree, 'package.json').devDependencies.typescript).toBe(
      TYPESCRIPT_6
    );
    const skipped = expect.stringContaining(
      "The migration couldn't parse packages/a/package.json"
    );
    expect(result.nextSteps).toContainEqual(skipped);
    expect(result.agentContext).toContainEqual(skipped);
  });

  it.each<[string, () => void]>([
    [
      'the workspaces list is empty',
      () =>
        writeJson(tree, 'package.json', {
          workspaces: [],
          devDependencies: { typescript: '~6.0.3' },
        }),
    ],
    [
      'nx.json has a null plugin entry',
      () => {
        writeJson(tree, 'package.json', {
          devDependencies: { typescript: '~6.0.3' },
        });
        setPlugins([
          null,
          { plugin: '@nx/js/typescript', options: { compiler: 'tsgo' } },
        ]);
      },
    ],
    [
      'a dependency spec is not a string',
      () => {
        setPackageManager('pnpm');
        writeJson(tree, 'package.json', {
          dependencies: { unrelated: null },
          devDependencies: { typescript: '~6.0.3' },
        });
      },
    ],
  ])('should still install TypeScript 7 when %s', async (_, arrange) => {
    arrange();

    await update(tree);

    expect(readJson(tree, 'package.json').devDependencies).toEqual({
      '@typescript/native': TYPESCRIPT_7,
      typescript: TYPESCRIPT_6,
    });
  });

  it.each<[string, () => void]>([
    [
      'no @nx/js/typescript registration uses tsgo',
      () =>
        setPlugins([
          '@nx/js/typescript',
          { plugin: '@nx/js/typescript', options: { compiler: 'tsc' } },
          { plugin: '@nx/vite/plugin', options: { compiler: 'tsgo' } },
        ]),
    ],
    ['the workspace has no nx.json', () => tree.delete('nx.json')],
  ])('should skip the AI step when %s', async (_, arrange) => {
    writeJson(tree, 'package.json', {
      devDependencies: { typescript: '~6.0.3' },
    });
    arrange();
    const before = tree.read('package.json', 'utf-8');

    expect(await update(tree)).toEqual({ skipAgentic: true });
    expect(tree.read('package.json', 'utf-8')).toBe(before);
  });
});
