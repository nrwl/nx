import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describeHooks, readDeclaredManifest } from './plugin-manifest';

describe('readDeclaredManifest', () => {
  let root: string;
  let pluginPath: string;

  beforeEach(() => {
    root = join(mkdtempSync(join(tmpdir(), 'plugin-manifest-')), 'pkg');
    mkdirSync(root, { recursive: true });
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: '@scope/pkg' })
    );
    pluginPath = join(root, 'plugin.js');
    writeFileSync(pluginPath, '');
    writeFileSync(
      join(root, 'nx-plugin.json'),
      JSON.stringify({
        plugins: {
          './plugin': {
            name: '@scope/pkg',
            createNodes: '**/thing.json',
            hooks: ['createDependencies', 'postTasksExecution'],
            dependenciesFromCreateNodes: false,
          },
        },
      })
    );
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('should answer for the subpath the plugin is named by', () => {
    expect(
      readDeclaredManifest(
        { plugin: '@scope/pkg/plugin', include: ['a/**'] },
        '@scope/pkg/plugin',
        pluginPath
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
      dependenciesFromCreateNodes: false,
      success: true,
    });
  });

  it('should declare nothing for a subpath the manifest does not list', () => {
    expect(
      readDeclaredManifest('@scope/pkg', '@scope/pkg', pluginPath)
    ).toBeNull();
  });

  it('should declare nothing for a plugin outside a package of its name', () => {
    expect(
      readDeclaredManifest('./tools/plugin.js', './tools/plugin.js', pluginPath)
    ).toBeNull();
  });

  it('should declare nothing when the package ships no manifest', () => {
    rmSync(join(root, 'nx-plugin.json'));
    expect(
      readDeclaredManifest('@scope/pkg/plugin', '@scope/pkg/plugin', pluginPath)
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
        dependenciesFromCreateNodes: true,
      })
    );
  });
});
