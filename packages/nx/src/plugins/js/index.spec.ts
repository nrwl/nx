import {
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import Module from 'node:module';
import { dirname, join } from 'node:path';
import type { ProjectGraphExternalNode } from '../../config/project-graph';
import {
  localPathPackagesBunLock,
  workspaceNameLocalPathBunLock,
} from './lock-file/__fixtures__/bun/local-path-packages.bun.lock';
import { linkedProjectBunLock } from './lock-file/__fixtures__/bun/linked-project.bun.lock';
import { overriddenLocalPathBunLock } from './lock-file/__fixtures__/bun/overridden-local-path.bun.lock';
import {
  patchedPackagesBunLock,
  unpatchedPackagesBunLock,
} from './lock-file/__fixtures__/bun/patched-packages.bun.lock';
import linkedProjectPnpmLock from './lock-file/__fixtures__/linked-project/pnpm-lock.yaml';
import localPathPackagesPnpmLock from './lock-file/__fixtures__/local-path-packages/pnpm-lock.yaml';
import overriddenLocalPathPnpmLock from './lock-file/__fixtures__/overridden-local-path/pnpm-lock.yaml';

const { root, workspaceDataDirectory } = vi.hoisted(() => {
  const { mkdtempSync, realpathSync } = require('node:fs');
  const { tmpdir } = require('node:os');
  const { join } = require('node:path');
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'nx-js-plugin-')));
  return {
    root,
    workspaceDataDirectory: join(root, '.nx', 'workspace-data'),
  };
});

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    // `bun bun.lockb` prints the binary lockfile as a yarn lockfile, so specs
    // write yarn lockfile text to bun.lockb and this returns it unchanged.
    execSync: ((command: string, options) =>
      command.startsWith('bun ') && command.endsWith('bun.lockb')
        ? require('node:fs').readFileSync(command.slice('bun '.length), 'utf-8')
        : actual.execSync(command, options)) as typeof actual.execSync,
  };
});
// nx's own install always resolves typescript in this repo, so specs that need
// it unresolvable flip this.
const typescriptResolution = vi.hoisted(() => ({ resolvable: true }));
vi.mock('../../utils/installation-directory', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../utils/installation-directory')>();
  return {
    ...actual,
    resolveFromWorkspace: (specifier: string, root?: string) => {
      if (specifier === 'typescript' && !typescriptResolution.resolvable) {
        throw Object.assign(new Error(`Cannot find module 'typescript'`), {
          code: 'MODULE_NOT_FOUND',
        });
      }
      return actual.resolveFromWorkspace(specifier, root);
    },
  };
});
vi.mock('../../utils/workspace-root', () => ({ workspaceRoot: root }));
vi.mock('../../utils/cache-directory', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils/cache-directory')>()),
  workspaceDataDirectory,
}));

function write(path: string, content: string) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}

function writeWorkspace(rootDevDependencies: Record<string, string>) {
  const packages: Record<string, Record<string, string>> = {
    'a@1.0.0': { x: '1.0.0' },
    'b@1.0.0': { x: '2.0.0' },
    'x@1.0.0': {},
    'x@2.0.0': {},
  };
  for (const [name, version] of Object.entries(rootDevDependencies)) {
    packages[`${name}@${version}`] ??= {};
  }
  write(
    'package.json',
    JSON.stringify({ devDependencies: rootDevDependencies })
  );
  write(
    'pnpm-lock.yaml',
    [
      "lockfileVersion: '9.0'",
      'importers:',
      '  .:',
      '    devDependencies:',
      ...Object.entries(rootDevDependencies).flatMap(([name, version]) => [
        `      ${name}:`,
        `        specifier: ${version}`,
        `        version: ${version}`,
      ]),
      'packages:',
      ...Object.keys(packages).flatMap((key) => [
        `  ${key}:`,
        `    resolution: {integrity: sha512-${key}}`,
      ]),
      'snapshots:',
      ...Object.entries(packages).flatMap(([key, dependencies]) =>
        Object.keys(dependencies).length === 0
          ? [`  ${key}: {}`]
          : [
              `  ${key}:`,
              '    dependencies:',
              ...Object.entries(dependencies).map(
                ([name, version]) => `      ${name}: ${version}`
              ),
            ]
      ),
    ].join('\n')
  );
  for (const [name, version] of Object.entries(rootDevDependencies)) {
    write(`node_modules/${name}/package.json`, JSON.stringify({ version }));
  }
}

// A fresh module registry, Node resolution cache and workspace index stand in
// for the next graph computation's process.
async function loadPluginInNewProcess() {
  vi.resetModules();
  // `_pathCache` is an internal Node API not exposed in @types/node.
  (Module as any)._pathCache = Object.create(null);
  const plugin = await import('./index');
  (await import('../../utils/workspace-context')).resetWorkspaceContext();
  return plugin;
}

async function createExternalNodes(
  plugin: Awaited<ReturnType<typeof loadPluginInNewProcess>>,
  lockFile = 'pnpm-lock.yaml'
): Promise<Record<string, ProjectGraphExternalNode>> {
  const [, createNodes] = plugin.createNodes;
  const [[, result]] = await createNodes([lockFile], undefined, {
    nxJsonConfiguration: {},
    workspaceRoot: root,
  });
  return result.externalNodes;
}

async function createDependencies(
  plugin: Awaited<ReturnType<typeof loadPluginInNewProcess>>,
  externalNodes: Record<string, ProjectGraphExternalNode>,
  // Files per project root, which also names the project
  projectFiles: Record<string, string[]> = {}
) {
  const projectFileMap = Object.fromEntries(
    Object.entries(projectFiles).map(([projectRoot, files]) => [
      projectRoot,
      files.map((file) => ({ file, hash: file })),
    ])
  );
  return await plugin.createDependencies(undefined, {
    nxJsonConfiguration: {
      pluginsConfig: { '@nx/js': { analyzeSourceFiles: true } },
    },
    workspaceRoot: root,
    externalNodes,
    projects: Object.fromEntries(
      Object.keys(projectFiles).map((projectRoot) => [
        projectRoot,
        { root: projectRoot },
      ])
    ),
    fileMap: { projectFileMap, nonProjectFiles: [] },
    filesToProcess: { projectFileMap, nonProjectFiles: [] },
  });
}

const yarnLockFile = `# yarn lockfile v1

a@1.0.0:
  version "1.0.0"
  resolved "https://registry.yarnpkg.com/a/-/a-1.0.0.tgz"
  integrity sha512-a
  dependencies:
    x "1.0.0"

x@1.0.0:
  version "1.0.0"
  resolved "https://registry.yarnpkg.com/x/-/x-1.0.0.tgz"
  integrity sha512-x
`;

const yarnLockFileWithTwoVersionsOfX = `${yarnLockFile}
b@1.0.0:
  version "1.0.0"
  resolved "https://registry.yarnpkg.com/b/-/b-1.0.0.tgz"
  integrity sha512-b
  dependencies:
    x "2.0.0"

x@2.0.0:
  version "2.0.0"
  resolved "https://registry.yarnpkg.com/x/-/x-2.0.0.tgz"
  integrity sha512-x2
`;

describe('nx/js/dependencies-and-lockfile', () => {
  beforeEach(() => {
    write('nx.json', '{}');
    write('node_modules/.modules.yaml', '{"hoistedDependencies": {}}');
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    typescriptResolution.resolvable = true;
    vi.restoreAllMocks();
  });

  it('should not reuse lockfile dependencies computed against differently named external nodes', async () => {
    // Yarn names a node from node_modules when the root lists the package with
    // two ranges, so an install can rename it without changing the lockfile.
    write(
      'package.json',
      JSON.stringify({
        dependencies: { x: '1.0.0' },
        devDependencies: { a: '1.0.0', b: '1.0.0', x: '2.0.0' },
      })
    );
    write('yarn.lock', yarnLockFileWithTwoVersionsOfX);
    const first = await loadPluginInNewProcess();
    const firstNodes = await createExternalNodes(first, 'yarn.lock');
    expect(Object.keys(firstNodes)).toContain('npm:x@1.0.0');

    // A second process misses the first's nodes cache and sees x@1.0.0 linked
    // at the root, which renames its node to `npm:x`.
    rmSync(workspaceDataDirectory, { recursive: true });
    write('node_modules/x/package.json', JSON.stringify({ version: '1.0.0' }));
    const second = await loadPluginInNewProcess();
    const secondNodes = await createExternalNodes(second, 'yarn.lock');
    await createDependencies(first, firstNodes);

    expect(await createDependencies(second, secondNodes)).toEqual([
      { source: 'npm:a', target: 'npm:x', type: 'static' },
      { source: 'npm:b', target: 'npm:x@2.0.0', type: 'static' },
    ]);
  });

  it.each([
    [
      'the root starts declaring x',
      { devDependencies: { a: '1.0.0', b: '1.0.0', x: '2.0.0' } },
    ],
    [
      'a root resolution starts targeting x',
      {
        devDependencies: { a: '1.0.0', b: '1.0.0' },
        resolutions: { 'b/x': '2.0.0' },
      },
    ],
  ])(
    'should not reuse Yarn external nodes after %s',
    async (_, rootManifest) => {
      write(
        'package.json',
        JSON.stringify({ devDependencies: { a: '1.0.0', b: '1.0.0' } })
      );
      write('yarn.lock', yarnLockFileWithTwoVersionsOfX);
      write(
        'node_modules/x/package.json',
        JSON.stringify({ version: '2.0.0' })
      );
      expect(
        await createExternalNodes(await loadPluginInNewProcess(), 'yarn.lock')
      ).not.toHaveProperty('npm:x');

      // The lockfile stays as it was.
      write('package.json', JSON.stringify(rootManifest));
      const nodes = await createExternalNodes(
        await loadPluginInNewProcess(),
        'yarn.lock'
      );

      expect(nodes['npm:x'].data.version).toEqual('2.0.0');
    }
  );

  it('should name pnpm external nodes the same however node_modules is linked', async () => {
    writeWorkspace({ a: '1.0.0', b: '1.0.0', x: '1.0.0' });
    rmSync(join(root, 'node_modules', 'x'), { recursive: true });
    const before = await createExternalNodes(await loadPluginInNewProcess());

    rmSync(workspaceDataDirectory, { recursive: true });
    write('node_modules/x/package.json', JSON.stringify({ version: '2.0.0' }));
    const after = await createExternalNodes(await loadPluginInNewProcess());

    expect(after).toEqual(before);
    expect(before['npm:x'].data.version).toEqual('1.0.0');
  });

  it('should recompute a cache that another process left partially written', async () => {
    writeWorkspace({ a: '1.0.0', b: '1.0.0' });
    const first = await loadPluginInNewProcess();
    const firstNodes = await createExternalNodes(first);
    await createDependencies(first, firstNodes);

    for (const file of readdirSync(workspaceDataDirectory)) {
      if (file.endsWith('.json')) {
        const path = join(workspaceDataDirectory, file);
        writeFileSync(path, readFileSync(path, 'utf-8').slice(0, 100));
      }
    }

    const second = await loadPluginInNewProcess();
    const secondNodes = await createExternalNodes(second);

    expect(secondNodes).toEqual(firstNodes);
    expect(await createDependencies(second, secondNodes)).toEqual([
      { source: 'npm:a', target: 'npm:x@1.0.0', type: 'static' },
      { source: 'npm:b', target: 'npm:x@2.0.0', type: 'static' },
    ]);
  });

  it('should create dependencies from the lockfile that createNodes read', async () => {
    writeWorkspace({ a: '1.0.0', b: '1.0.0' });
    // An earlier graph computation cached these nodes.
    await createExternalNodes(await loadPluginInNewProcess());
    const plugin = await loadPluginInNewProcess();
    const nodes = await createExternalNodes(plugin);

    // An install adds a package before createDependencies runs.
    writeWorkspace({ a: '1.0.0', b: '1.0.0', c: '1.0.0' });

    expect(await createDependencies(plugin, nodes)).toEqual([
      { source: 'npm:a', target: 'npm:x@1.0.0', type: 'static' },
      { source: 'npm:b', target: 'npm:x@2.0.0', type: 'static' },
    ]);
  });

  it('should parse dependencies in the lockfile format that createNodes read', async () => {
    write('package.json', JSON.stringify({ devDependencies: { a: '1.0.0' } }));
    write('bun.lockb', yarnLockFile);
    const plugin = await loadPluginInNewProcess();
    const nodes = await createExternalNodes(plugin, 'bun.lockb');

    // Bun migrates to the text lockfile before createDependencies runs.
    write('bun.lock', '{}');

    expect(await createDependencies(plugin, nodes)).toEqual([
      { source: 'npm:a', target: 'npm:x', type: 'static' },
    ]);
  });

  it('should hash the patch files of patched Bun packages', async () => {
    const dependencies = {
      'is-odd': '1.0.0',
      'odd-alias': 'npm:is-odd@2.0.0',
      'left-pad': '1.1.0',
    };
    const writeBunWorkspace = (
      patchedDependencies: Record<string, string> | undefined
    ) => {
      write(
        'package.json',
        JSON.stringify({ name: 'root', dependencies, patchedDependencies })
      );
      write(
        'bun.lock',
        patchedDependencies ? patchedPackagesBunLock : unpatchedPackagesBunLock
      );
    };
    const hashes = async () => {
      const nodes = await createExternalNodes(
        await loadPluginInNewProcess(),
        'bun.lock'
      );
      return Object.fromEntries(
        ['npm:is-odd@1.0.0', 'npm:odd-alias', 'npm:is-odd@2.0.0'].map(
          (name) => [name, nodes[name].data.hash]
        )
      );
    };
    writeBunWorkspace(undefined);
    const unpatched = await hashes();

    write('patches/is-odd@1.0.0.patch', 'P1');
    write('custom/is-odd@2.0.0.patch', 'A1');
    writeBunWorkspace({
      'is-odd@1.0.0': 'patches/is-odd@1.0.0.patch',
      'is-odd@2.0.0': 'custom/is-odd@2.0.0.patch',
    });
    const patched = await hashes();
    // bun.lock records only the path, so an edit leaves the lockfile as is.
    write('patches/is-odd@1.0.0.patch', 'P2');
    const edited = await hashes();
    rmSync(join(root, 'patches/is-odd@1.0.0.patch'));
    const missing = await hashes();

    for (const name of Object.keys(unpatched)) {
      expect(patched[name]).not.toBe(unpatched[name]);
    }
    expect(edited['npm:is-odd@1.0.0']).not.toBe(patched['npm:is-odd@1.0.0']);
    expect(edited['npm:odd-alias']).toBe(patched['npm:odd-alias']);
    expect(missing['npm:is-odd@1.0.0']).not.toBe(unpatched['npm:is-odd@1.0.0']);
    expect(missing['npm:is-odd@1.0.0']).not.toBe(edited['npm:is-odd@1.0.0']);
    expect(
      (await createExternalNodes(await loadPluginInNewProcess(), 'bun.lock'))[
        'npm:left-pad@1.1.0'
      ].data.hash
    ).toBe(
      'sha512-C8cw/7VpfXLj8Yjlmux8lqb3mfIe3vEXTdik/cXTuzZ8FXJnu45UAWp94XlWWmcW7Yxl74wvHw8w10wIHNGHRQ=='
    );
  });

  it.each([
    ['bun.lock', localPathPackagesBunLock],
    ['pnpm-lock.yaml', localPathPackagesPnpmLock],
  ])(
    'should hash the contents of local path packages in %s',
    async (lockFile, lockFileContent) => {
      write(
        'package.json',
        JSON.stringify({
          name: 'root',
          dependencies: {
            vend: 'file:./vendor/vend',
            ignored: 'file:./vendor/ignored',
            vtar: 'file:./vendor/vtar-1.0.0.tgz',
            lnk: 'link:vendor/lnk',
            alias: 'file:./vendor/real',
          },
        })
      );
      write('.gitignore', 'vendor/ignored\nvendor/vend/dist\n');
      write(lockFile, lockFileContent);
      // `vend` declares the `ttar` tarball.
      const sources = [
        ['vend', 'vendor/vend/index.js'],
        ['vtar', 'vendor/vtar-1.0.0.tgz'],
        ['lnk', 'vendor/lnk/index.js'],
        ['ttar', 'vendor/ttar-1.0.0.tgz'],
        ['alias', 'vendor/real/index.js'],
      ];
      const ignoredSources = [
        'vendor/vend/dist/index.js',
        'vendor/ignored/index.js',
      ];
      const names = [...new Set([...sources.map(([name]) => name), 'ignored'])];
      for (const source of [...sources.map(([, s]) => s), ...ignoredSources]) {
        write(source, 'V1');
      }
      // Every node of a package, so a package that also has a bare node
      // changes only when all of them do.
      const hashes = async () => {
        const plugin = await loadPluginInNewProcess();
        const nodes = await createExternalNodes(plugin, lockFile);
        return Object.fromEntries(
          names.map((name) => [
            name,
            Object.values(nodes)
              .filter((node) => node.data.packageName === name)
              .map((node) => node.data.hash),
          ])
        );
      };
      const before = await hashes();

      for (const [name, source] of sources) {
        write(source, 'V2');
        const after = await hashes();
        write(source, 'V1');

        expect(before[name].length).toBeGreaterThan(0);
        for (const [otherName, otherHashes] of Object.entries(before)) {
          if (otherName === name) {
            for (const [i, hash] of after[name].entries()) {
              expect(hash).not.toBe(otherHashes[i]);
            }
          } else {
            expect(after[otherName]).toEqual(otherHashes);
          }
        }
      }

      for (const source of ignoredSources) {
        write(source, 'V2');
        expect(await hashes()).toEqual(before);
        write(source, 'V1');
      }

      // A missing directory hashes like one with only ignored files, so
      // building one keeps the hash
      rmSync(join(root, 'vendor/vend/dist'), { recursive: true });
      rmSync(join(root, 'vendor/ignored'), { recursive: true });
      expect(await hashes()).toEqual(before);
    }
  );

  // apps/api vendors its own `util`, and apps/web links the workspace `util`.
  it('should hash a vendored package named like a workspace package in bun.lock', async () => {
    write('package.json', JSON.stringify({ name: 'root' }));
    write('bun.lock', workspaceNameLocalPathBunLock);
    write('vendor/util/index.js', 'V1');
    const before = await createExternalNodes(
      await loadPluginInNewProcess(),
      'bun.lock'
    );
    write('vendor/util/index.js', 'V2');
    const after = await createExternalNodes(
      await loadPluginInNewProcess(),
      'bun.lock'
    );

    expect(Object.keys(before)).toEqual(['npm:util@file:vendor/util']);
    expect(after['npm:util@file:vendor/util'].data.hash).not.toBe(
      before['npm:util@file:vendor/util'].data.hash
    );
  });

  // lib and control declare the vendored `ms`, and an override installs the
  // registry `ms` of the same version for lib.
  it.each([
    ['pnpm-lock.yaml', overriddenLocalPathPnpmLock, 'npm:ms'],
    ['bun.lock', overriddenLocalPathBunLock, 'npm:ms@2.1.3'],
  ])(
    'should depend on the copy each project installs when an override replaces a local package in %s',
    async (lockFile, lockFileContent, registryNode) => {
      write(
        'package.json',
        JSON.stringify({
          name: 'ovr-root',
          workspaces: ['libs/*'],
          dependencies: { ms: '2.1.3' },
        })
      );
      write(lockFile, lockFileContent);
      write(
        'vendor/ms/package.json',
        JSON.stringify({ name: 'ms', version: '2.1.3' })
      );
      const projectFiles: Record<string, string[]> = {};
      for (const project of ['libs/lib', 'libs/control']) {
        write(
          `${project}/package.json`,
          JSON.stringify({ dependencies: { ms: 'file:../../vendor/ms' } })
        );
        write(`${project}/src/index.ts`, `import ms from 'ms';`);
        write(
          `${project}/node_modules/ms/package.json`,
          JSON.stringify({ name: 'ms', version: '2.1.3' })
        );
        projectFiles[project] = [
          `${project}/package.json`,
          `${project}/src/index.ts`,
        ];
      }
      const plugin = await loadPluginInNewProcess();

      const dependencies = await createDependencies(
        plugin,
        await createExternalNodes(plugin, lockFile),
        projectFiles
      );

      expect(
        dependencies
          .filter(({ source }) => source in projectFiles)
          .map(({ sourceFile, target }) => [sourceFile, target])
          .sort()
      ).toEqual([
        ['libs/control/package.json', 'npm:ms@file:vendor/ms'],
        ['libs/control/src/index.ts', 'npm:ms@file:vendor/ms'],
        ['libs/lib/package.json', registryNode],
        ['libs/lib/src/index.ts', registryNode],
      ]);
    }
  );

  // apps/a links x to libs/x/dist inside the project libs/x, and apps/b to the
  // plain directory vendor/x. Neither target is in the package manager's
  // workspaces.
  it.each([
    ['pnpm-lock.yaml', linkedProjectPnpmLock, 'npm:x', 'npm:x'],
    [
      'bun.lock',
      linkedProjectBunLock,
      'npm:x@link:./libs/x/dist',
      'npm:x@link:./vendor/x',
    ],
  ])(
    'should depend on the project a link points to and on the link in %s, built or not',
    async (lockFile, lockFileContent, projectLinkNode, vendoredNode) => {
      write(
        'package.json',
        JSON.stringify({ name: 'rvws', workspaces: ['apps/*'] })
      );
      write(lockFile, lockFileContent);
      write(
        'vendor/x/package.json',
        JSON.stringify({ name: 'x', version: '1.0.0' })
      );
      const projectFiles: Record<string, string[]> = {};
      for (const [app, target] of [
        ['apps/a', 'libs/x/dist'],
        ['apps/b', 'vendor/x'],
      ]) {
        write(
          `${app}/package.json`,
          JSON.stringify({ dependencies: { x: `link:../../${target}` } })
        );
        write(`${app}/src/index.ts`, `import x from 'x';`);
        mkdirSync(join(root, app, 'node_modules'));
        symlinkSync(`../../../${target}`, join(root, app, 'node_modules/x'));
        projectFiles[app] = [`${app}/package.json`, `${app}/src/index.ts`];
      }

      for (const built of [false, true]) {
        if (built) {
          write(
            'libs/x/dist/package.json',
            JSON.stringify({ name: 'x', version: '1.0.0' })
          );
        }
        const plugin = await loadPluginInNewProcess();

        const dependencies = await createDependencies(
          plugin,
          await createExternalNodes(plugin, lockFile),
          {
            ...projectFiles,
            'libs/x': built ? ['libs/x/dist/package.json'] : [],
          }
        );

        expect(
          dependencies
            .filter(({ source }) => source.startsWith('apps/'))
            .map(({ sourceFile, target }) => [sourceFile, target])
            .sort()
        ).toEqual([
          ['apps/a/package.json', 'libs/x'],
          ['apps/a/package.json', projectLinkNode],
          ['apps/a/src/index.ts', 'libs/x'],
          ['apps/a/src/index.ts', projectLinkNode],
          ['apps/b/package.json', vendoredNode],
          ['apps/b/src/index.ts', vendoredNode],
        ]);
      }
    }
  );

  // apps/a reaches libs/x/dist through out, a link that dangles until the build
  // creates libs/x. Node can't resolve `via/../x` past the link via, so that
  // chain keeps only the link's node.
  it.each([
    ['libs/x', ['apps/a/package.json', 'apps/a/src/index.ts']],
    ['via/../x', []],
  ])(
    'should follow a link through another link to %s, built or not',
    async (outTarget, libsXSourceFiles) => {
      write(
        'package.json',
        JSON.stringify({ name: 'rvws', workspaces: ['apps/*'] })
      );
      write('bun.lock', linkedProjectBunLock);
      write(
        'apps/a/package.json',
        JSON.stringify({ dependencies: { x: 'link:../../libs/x/dist' } })
      );
      write('apps/a/src/index.ts', `import x from 'x';`);
      mkdirSync(join(root, 'apps/a/node_modules'));
      symlinkSync('../../../out/dist', join(root, 'apps/a/node_modules/x'));
      symlinkSync(outTarget, join(root, 'out'));
      mkdirSync(join(root, 'libs/anchor'), { recursive: true });
      symlinkSync('libs/anchor', join(root, 'via'));

      for (const built of [false, true]) {
        if (built) {
          write(
            'libs/x/dist/package.json',
            JSON.stringify({ name: 'x', version: '1.0.0' })
          );
        }
        const plugin = await loadPluginInNewProcess();

        const dependencies = await createDependencies(
          plugin,
          await createExternalNodes(plugin, 'bun.lock'),
          {
            'apps/a': ['apps/a/package.json', 'apps/a/src/index.ts'],
            'libs/x': built ? ['libs/x/dist/package.json'] : [],
          }
        );

        const sourceFilesDependingOn = (isTarget: (t: string) => boolean) =>
          dependencies
            .filter(({ target }) => isTarget(target))
            .map(({ sourceFile }) => sourceFile)
            .sort();
        expect(sourceFilesDependingOn((t) => t === 'libs/x')).toEqual(
          libsXSourceFiles
        );
        expect(sourceFilesDependingOn((t) => t.startsWith('npm:x'))).toEqual([
          'apps/a/package.json',
          'apps/a/src/index.ts',
        ]);
      }
    }
  );

  // The project apps holds its own copy of x, which Node loads for apps/a until
  // the build creates the target of apps/a's link.
  it('should not depend on the project that holds the copy an import loads', async () => {
    write(
      'package.json',
      JSON.stringify({ name: 'rvws', workspaces: ['apps/*'] })
    );
    write('bun.lock', linkedProjectBunLock);
    write(
      'apps/node_modules/x/package.json',
      JSON.stringify({ name: 'x', version: '3.0.0' })
    );
    write(
      'apps/a/package.json',
      JSON.stringify({ dependencies: { x: 'link:../../libs/x/dist' } })
    );
    write('apps/a/src/index.ts', `import x from 'x';`);
    mkdirSync(join(root, 'apps/a/node_modules'));
    symlinkSync('../../../libs/x/dist', join(root, 'apps/a/node_modules/x'));

    for (const built of [false, true]) {
      if (built) {
        write(
          'libs/x/dist/package.json',
          JSON.stringify({ name: 'x', version: '1.0.0' })
        );
      }
      const plugin = await loadPluginInNewProcess();

      const dependencies = await createDependencies(
        plugin,
        await createExternalNodes(plugin, 'bun.lock'),
        {
          apps: [],
          'apps/a': ['apps/a/package.json', 'apps/a/src/index.ts'],
          'libs/x': built ? ['libs/x/dist/package.json'] : [],
        }
      );

      expect(
        dependencies
          .filter(({ target }) => !target.startsWith('npm:'))
          .map(({ sourceFile, target }) => [sourceFile, target])
          .sort()
      ).toEqual(
        built
          ? [
              ['apps/a/package.json', 'libs/x'],
              ['apps/a/src/index.ts', 'libs/x'],
            ]
          : []
      );
    }
  });

  it('should depend on the local copy npm nests under a project', async () => {
    write(
      'package.json',
      JSON.stringify({
        name: 'rvws',
        workspaces: ['libs/*'],
        dependencies: { x: 'file:vendor/x.tgz' },
      })
    );
    write(
      'package-lock.json',
      readFileSync(
        join(
          __dirname,
          'lock-file/__fixtures__/nested-local-path/package-lock.json.fixture'
        ),
        'utf-8'
      )
    );
    write(
      'libs/a/package.json',
      JSON.stringify({ name: '@rv/a', dependencies: { x: 'file:x-a.tgz' } })
    );
    write('libs/a/src/index.ts', `import x from 'x';`);
    write(
      'libs/a/node_modules/x/package.json',
      JSON.stringify({ name: 'x', version: '1.0.0' })
    );
    const projectFiles = {
      'libs/a': ['libs/a/package.json', 'libs/a/src/index.ts'],
    };
    const plugin = await loadPluginInNewProcess();

    const dependencies = await createDependencies(
      plugin,
      await createExternalNodes(plugin, 'package-lock.json'),
      projectFiles
    );

    expect(
      dependencies
        .filter(({ source }) => source === 'libs/a')
        .map(({ sourceFile, target }) => [sourceFile, target])
        .sort()
    ).toEqual([
      ['libs/a/package.json', 'npm:x@file:libs/a/x-a.tgz'],
      ['libs/a/src/index.ts', 'npm:x@file:libs/a/x-a.tgz'],
    ]);
  });

  it.each([
    { rootTsConfig: true, typescriptResolvable: false, warns: true },
    { rootTsConfig: false, typescriptResolvable: false, warns: false },
    { rootTsConfig: true, typescriptResolvable: true, warns: false },
  ])(
    'should create import dependencies with root tsconfig $rootTsConfig and typescript resolvable $typescriptResolvable',
    async ({ rootTsConfig, typescriptResolvable, warns }) => {
      typescriptResolution.resolvable = typescriptResolvable;
      if (rootTsConfig) {
        write('tsconfig.base.json', '{}');
      }
      write('libs/a/src/index.ts', 'export const a = 1;');
      // With a root tsconfig, the bare import reaches TypeScript module resolution.
      write(
        'libs/b/src/index.ts',
        `import { a } from '../../a/src/index';\nimport 'unknown-package';`
      );
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const plugin = await loadPluginInNewProcess();

      const dependencies = await createDependencies(
        plugin,
        {},
        {
          'libs/a': ['libs/a/src/index.ts'],
          'libs/b': ['libs/b/src/index.ts'],
        }
      );

      expect(
        dependencies.map(({ sourceFile, target }) => [sourceFile, target])
      ).toEqual([['libs/b/src/index.ts', 'libs/a']]);
      expect(
        warn.mock.calls.some(([message]) =>
          String(message).includes('"typescript" package')
        )
      ).toBe(warns);
    }
  );

  it('should not create dependencies from a lockfile that createNodes skipped', async () => {
    write('package.json', JSON.stringify({ devDependencies: { a: '1.0.0' } }));
    write('yarn.lock', yarnLockFile);
    const plugin = await loadPluginInNewProcess();
    expect(
      await createDependencies(
        plugin,
        await createExternalNodes(plugin, 'yarn.lock')
      )
    ).toEqual([{ source: 'npm:a', target: 'npm:x', type: 'static' }]);

    // The workspace switches to pnpm before its first pnpm install.
    write('nx.json', JSON.stringify({ cli: { packageManager: 'pnpm' } }));
    expect(await createExternalNodes(plugin, 'yarn.lock')).toBeUndefined();

    expect(await createDependencies(plugin, {})).toEqual([]);
  });
});
