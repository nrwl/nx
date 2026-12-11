import type { CreateNodesContext } from '@nx/devkit';
import { globWithWorkspaceContext } from '@nx/devkit/internal';
import { TempFs } from '@nx/devkit/internal-testing-utils';
import { createNodes } from './node-plugin';

describe('@nx/js/node', () => {
  const createNodesFunction = createNodes[1];
  const originalCacheProjectGraph = process.env.NX_CACHE_PROJECT_GRAPH;
  let tempFs: TempFs;
  let context: CreateNodesContext;

  beforeEach(() => {
    process.env.NX_CACHE_PROJECT_GRAPH = 'false';
    tempFs = new TempFs('node-scripts');
    context = { nxJsonConfiguration: {}, workspaceRoot: tempFs.tempDir };
  });

  afterEach(() => {
    tempFs.cleanup();
    if (originalCacheProjectGraph === undefined) {
      delete process.env.NX_CACHE_PROJECT_GRAPH;
    } else {
      process.env.NX_CACHE_PROJECT_GRAPH = originalCacheProjectGraph;
    }
  });

  async function targetsFor(
    files: Record<string, string>,
    root: string,
    options = {}
  ) {
    await tempFs.createFiles(files);
    // What the host would hand over for the plugin's glob.
    const matched = await globWithWorkspaceContext(tempFs.tempDir, [
      createNodes[0],
    ]);
    const results = await createNodesFunction(matched, options, context);
    const targets = results.find(([, r]) => r.projects?.[root])?.[1].projects?.[
      root
    ]?.targets;
    if (!targets) throw new Error(`No targets inferred for ${root}`);
    return targets;
  }

  it('should only claim node shebangs', async () => {
    const targets = await targetsFor(
      {
        'package.json': '{ "name": "root", "nx": {} }',
        'scripts/a.js': '#!/usr/bin/env node\n',
        'scripts/b.ts': '#!/usr/bin/env -S npx tsx\n',
      },
      '.'
    );

    expect(Object.keys(targets)).toEqual(['a']);
    expect(targets.a.command).toBe('node --watch scripts/a.js');
  });

  it('should infer serve from the header @nx/node:application writes', async () => {
    const targets = await targetsFor(
      {
        'package.json':
          '{ "name": "root", "nx": {}, "workspaces": ["apps/*"] }',
        'apps/api/package.json': '{ "name": "api" }',
        'apps/api/src/main.ts':
          '#!/usr/bin/env node\n// @nx-target-name: serve\nconsole.log("hi");\n',
      },
      'apps/api'
    );

    expect(targets).toEqual({
      serve: expect.objectContaining({
        command: 'node --watch src/main.ts',
        continuous: true,
        dependsOn: [{ target: 'watch-deps', waitFor: 'ready' }],
        options: { cwd: 'apps/api' },
      }),
    });
  });

  it('should use the configured dependencies in watch mode only', async () => {
    const files = {
      'package.json': '{ "name": "root", "nx": {} }',
      'scripts/a.js': '#!/usr/bin/env node\n',
    };

    const watching = await targetsFor(files, '.', {
      watchDependsOn: ['watch-libs'],
    });
    expect(watching.a.dependsOn).toEqual(['watch-libs']);

    const once = await targetsFor(files, '.', { watch: false });
    expect(once.a.command).toBe('node scripts/a.js');
    expect(once.a.dependsOn).toBeUndefined();
  });

  it('should infer bin targets', async () => {
    const targets = await targetsFor(
      {
        'package.json':
          '{ "name": "root", "nx": {}, "workspaces": ["packages/*"] }',
        'packages/cli/package.json': JSON.stringify({
          name: '@proj/cli',
          bin: { cli: './bin/cli.js', 'cli-dist': './dist/cli.js' },
        }),
        'packages/cli/bin/cli.js': 'require("../dist/cli.js");\n',
        'packages/tool/package.json': JSON.stringify({
          name: '@proj/tool',
          bin: 'dist/index.js',
        }),
      },
      'packages/cli'
    );

    expect(targets).toMatchInlineSnapshot(`
      {
        "cli": {
          "cache": false,
          "command": "node bin/cli.js",
          "metadata": {
            "description": "Runs the cli bin",
            "technologies": [
              "node",
            ],
          },
          "options": {
            "cwd": "packages/cli",
          },
        },
        "cli-dist": {
          "cache": false,
          "command": "node dist/cli.js",
          "dependsOn": [
            "build",
          ],
          "metadata": {
            "description": "Runs the cli-dist bin",
            "technologies": [
              "node",
            ],
          },
          "options": {
            "cwd": "packages/cli",
          },
        },
      }
    `);
  });

  it('should infer a string bin named after the unscoped package, with no scripts beside it', async () => {
    const targets = await targetsFor(
      {
        'package.json':
          '{ "name": "root", "nx": {}, "workspaces": ["packages/*"] }',
        'packages/tool/package.json': JSON.stringify({
          name: '@proj/tool',
          bin: 'dist/index.js',
        }),
      },
      'packages/tool',
      { binDependsOn: ['compile'] }
    );

    expect(targets.tool.command).toBe('node dist/index.js');
    expect(targets.tool.dependsOn).toEqual(['compile']);
  });

  it('should prefer a script target over a bin with the same name', async () => {
    const targets = await targetsFor(
      {
        'package.json': JSON.stringify({
          name: 'root',
          nx: {},
          bin: { release: './dist/r.js' },
        }),
        'scripts/release.mjs': '#!/usr/bin/env node\n',
      },
      '.'
    );

    expect(targets.release.command).toBe('node --watch scripts/release.mjs');
  });
});
