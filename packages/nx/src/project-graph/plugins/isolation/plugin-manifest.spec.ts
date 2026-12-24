import {
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describeHooks, readDeclaredManifest } from './plugin-manifest';

describe('readDeclaredManifest', () => {
  let workspace: string;
  let root: string;
  let pluginPath: string;

  beforeEach(() => {
    workspace = mkdtempSync(join(tmpdir(), 'plugin-manifest-'));
    root = join(workspace, 'pkg');
    mkdirSync(root, { recursive: true });
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: '@scope/pkg', 'nx-plugins': './nx-plugin.json' })
    );
    pluginPath = join(root, 'plugin.js');
    writeFileSync(pluginPath, '');
    writeFileSync(
      join(root, 'nx-plugin.json'),
      JSON.stringify({
        plugins: {
          './plugin': {
            name: '@scope/pkg',
            hooks: {
              createNodes: { pattern: '**/thing.json' },
              createDependencies: { standalone: true },
              postTasksExecution: {},
            },
          },
        },
      })
    );
  });
  afterEach(() => rmSync(workspace, { recursive: true, force: true }));

  it('should answer for the subpath the plugin is named by', () => {
    expect(
      readDeclaredManifest(
        { plugin: '@scope/pkg/plugin', include: ['a/**'] },
        '@scope/pkg/plugin',
        pluginPath,
        workspace
      )
    ).toEqual({
      name: '@scope/pkg',
      include: ['a/**'],
      exclude: undefined,
      createNodesPattern: '**/thing.json',
      hasCreateDependencies: true,
      hasProcessProjectGraph: false,
      hasCreateMetadata: false,
      hasPreTasksExecution: false,
      hasPostTasksExecution: true,
      standaloneDependencies: true,
      standaloneMetadata: false,
      success: true,
    });
  });

  it('should take a hook that does not say it is standalone as one that is not', () => {
    writeFileSync(
      join(root, 'nx-plugin.json'),
      JSON.stringify({
        plugins: {
          './plugin': {
            name: '@scope/pkg',
            hooks: { createDependencies: {}, createMetadata: {} },
          },
        },
      })
    );
    expect(
      readDeclaredManifest(
        '@scope/pkg/plugin',
        '@scope/pkg/plugin',
        pluginPath,
        workspace
      )
    ).toMatchObject({
      hasCreateDependencies: true,
      hasCreateMetadata: true,
      standaloneDependencies: false,
      standaloneMetadata: false,
    });
  });

  it('should declare nothing for a subpath the manifest does not list', () => {
    expect(
      readDeclaredManifest('@scope/pkg', '@scope/pkg', pluginPath, workspace)
    ).toBeNull();
  });

  it('should declare nothing for a plugin outside a package of its name', () => {
    for (const moduleName of ['@other/pkg/plugin', '@scope/pkg-other/plugin']) {
      expect(
        readDeclaredManifest(moduleName, moduleName, pluginPath, workspace)
      ).toBeNull();
    }
  });

  it('should declare nothing for a relative specifier, whatever package.json is above it', () => {
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: '.', 'nx-plugins': './nx-plugin.json' })
    );
    writeFileSync(
      join(root, 'nx-plugin.json'),
      JSON.stringify({ plugins: { './plugin.js': { name: 'planted' } } })
    );
    expect(
      readDeclaredManifest('./plugin.js', './plugin.js', pluginPath, workspace)
    ).toBeNull();
  });

  it('should declare nothing for a package found above the workspace', () => {
    const nested = join(root, 'ws');
    mkdirSync(nested);
    const localPlugin = join(nested, 'plugin.js');
    writeFileSync(localPlugin, '');
    expect(
      readDeclaredManifest(
        '@scope/pkg/plugin',
        '@scope/pkg/plugin',
        localPlugin,
        nested
      )
    ).toBeNull();
  });

  it('should answer for a package in node_modules outside the workspace', () => {
    expect(
      readDeclaredManifest(
        '@scope/pkg/plugin',
        '@scope/pkg/plugin',
        pluginPath,
        join(workspace, 'elsewhere')
      )
    ).toBeNull();
    const installed = join(workspace, 'node_modules', '@scope', 'pkg');
    mkdirSync(dirname(installed), { recursive: true });
    renameSync(root, installed);
    expect(
      readDeclaredManifest(
        '@scope/pkg/plugin',
        '@scope/pkg/plugin',
        join(installed, 'plugin.js'),
        join(workspace, 'elsewhere')
      )?.name
    ).toBe('@scope/pkg');
  });

  it('should answer for a package in a workspace directory whose name starts with ..', () => {
    const dotted = join(workspace, '..pkgs');
    renameSync(root, dotted);
    expect(
      readDeclaredManifest(
        '@scope/pkg/plugin',
        '@scope/pkg/plugin',
        join(dotted, 'plugin.js'),
        workspace
      )?.name
    ).toBe('@scope/pkg');
  });

  it('should read the manifest from wherever package.json points', () => {
    mkdirSync(join(root, 'dist'));
    renameSync(join(root, 'nx-plugin.json'), join(root, 'dist', 'nx.json'));
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: '@scope/pkg', 'nx-plugins': './dist/nx.json' })
    );
    expect(
      readDeclaredManifest(
        '@scope/pkg/plugin',
        '@scope/pkg/plugin',
        pluginPath,
        workspace
      )?.name
    ).toBe('@scope/pkg');
  });

  it('should declare nothing when package.json does not point to a manifest', () => {
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: '@scope/pkg' })
    );
    expect(
      readDeclaredManifest(
        '@scope/pkg/plugin',
        '@scope/pkg/plugin',
        pluginPath,
        workspace
      )
    ).toBeNull();
  });

  it('should declare nothing when package.json is not an object', () => {
    writeFileSync(join(root, 'package.json'), 'null');
    expect(
      readDeclaredManifest(
        '@scope/pkg/plugin',
        '@scope/pkg/plugin',
        pluginPath,
        workspace
      )
    ).toBeNull();
  });

  it('should declare nothing when the package ships no manifest', () => {
    rmSync(join(root, 'nx-plugin.json'));
    expect(
      readDeclaredManifest(
        '@scope/pkg/plugin',
        '@scope/pkg/plugin',
        pluginPath,
        workspace
      )
    ).toBeNull();
  });
});

describe('describeHooks', () => {
  const base = {
    name: 'p',
    hasCreateDependencies: false,
    hasProcessProjectGraph: false,
    hasCreateMetadata: false,
    hasPreTasksExecution: false,
    hasPostTasksExecution: false,
    success: true as const,
  };

  it('should tell apart results that register different hooks', () => {
    expect(describeHooks(base)).not.toEqual(
      describeHooks({ ...base, hasCreateMetadata: true })
    );
  });

  it('should ignore what does not decide which hooks are called', () => {
    expect(describeHooks(base)).toEqual(
      describeHooks({
        ...base,
        include: ['a'],
        standaloneDependencies: true,
      })
    );
  });
});
