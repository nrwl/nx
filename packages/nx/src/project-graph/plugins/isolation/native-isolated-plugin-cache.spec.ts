import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const root = vi.hoisted(() => {
  const { mkdtempSync, realpathSync } = require('node:fs');
  const { tmpdir } = require('node:os');
  const { join } = require('node:path');
  return realpathSync(mkdtempSync(join(tmpdir(), 'native-plugin-cache-')));
});
const dataDir = vi.hoisted(() => `${root}/.nx/workspace-data`);
vi.mock('../../../utils/cache-directory', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../utils/cache-directory')>()),
  workspaceDataDirectory: dataDir,
  workspaceDataDirectoryForWorkspace: () => dataDir,
  sharedDataDirectory: () => dataDir,
}));
vi.mock('../../../utils/workspace-root', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../utils/workspace-root')>()),
  workspaceRoot: root,
}));
vi.mock('../../../utils/workspace-context', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('../../../utils/workspace-context')
  >()),
  globWithWorkspaceContext: async () => ['a/config.txt'],
}));

import { finishRecordings } from '../../../native';
import { removeDbConnections } from '../../../utils/db-connection';
import type { LoadedNxPlugin } from '../loaded-nx-plugin';
import { NativeIsolatedPlugin } from './native-isolated-plugin';
import { findTracer } from './read-tracing';
import { recordingsHandedOver } from './recordings';

const at = (path: string) => join(root, path);
const write = (path: string, content: string) => {
  mkdirSync(dirname(at(path)), { recursive: true });
  writeFileSync(at(path), content);
};
const context = { nxJsonConfiguration: {}, workspaceRoot: root };
const dependenciesContext = {
  ...context,
  projects: {},
  externalNodes: {},
  fileMap: { nonProjectFiles: [], projectFileMap: {} },
  filesToProcess: { nonProjectFiles: [], projectFileMap: {} },
};

// The tracer is built with the native module, which not every checkout has.
describe.skipIf(!findTracer())('NativeIsolatedPlugin with a cache', () => {
  const env = { ...process.env };
  let plugins: NativeIsolatedPlugin[];

  beforeAll(() => {
    write('package.json', '{}');
    write('nx.json', '{}');
    write('runs', '');
    write(
      'plugin.js',
      `
      const { appendFileSync, readFileSync } = require('node:fs');
      const ran = (hook) => appendFileSync(${JSON.stringify(at('runs'))}, hook + ' ');
      let state = 'none';
      module.exports = {
        name: 'cached-plugin',
        createNodes: ['**/config.txt', (files) => {
          ran('nodes');
          state = readFileSync(${JSON.stringify(at('a/config.txt'))}, 'utf8');
          return files.map((file) => [file, { projects: { a: { name: state } } }]);
        }],
        createDependencies: (options, { projects }) => {
          ran('dependencies');
          return [{ source: state, target: Object.keys(projects).join() || 'none', type: 'implicit' }];
        },
      };
      `
    );
  });
  beforeEach(() => {
    process.env.NX_PLUGIN_CACHE = 'true';
    delete process.env.NX_CACHE_PROJECT_GRAPH;
    write('a/config.txt', 'first');
    plugins = [];
  });
  afterEach(async () => {
    await settle();
    process.env = { ...env };
  });
  afterAll(() => {
    removeDbConnections();
    rmSync(root, { recursive: true, force: true });
  });

  async function load(fallBack?: () => Promise<LoadedNxPlugin>) {
    const plugin = await NativeIsolatedPlugin.load(
      at('plugin.js'),
      root,
      0,
      fallBack
    );
    plugins.push(plugin);
    return plugin;
  }

  async function settle() {
    plugins.splice(0).forEach((plugin) => plugin.shutdown());
    await recordingsHandedOver();
    finishRecordings();
  }

  /** Builds a graph as a new process would, and answers which hooks ran. */
  async function build(plugin?: NativeIsolatedPlugin, projects = {}) {
    plugin ??= await load();
    writeFileSync(at('runs'), '');
    const nodes = await plugin.createNodes![1](['a/config.txt'], context);
    const dependencies = await plugin.createDependencies!({
      ...dependenciesContext,
      projects,
    });
    await settle();
    return {
      name: nodes[0][2].projects!.a.name,
      source: dependencies[0].source,
      ran: readFileSync(at('runs'), 'utf8').trim(),
    };
  }

  it('reuses results until something they depend on changes', async () => {
    const first = { name: 'first', source: 'first' };
    expect(await build()).toEqual({ ...first, ran: 'nodes dependencies' });
    expect(await build()).toEqual({ ...first, ran: '' });

    write('a/config.txt', 'second');
    const second = { name: 'second', source: 'second' };
    expect(await build()).toEqual({ ...second, ran: 'nodes dependencies' });
    expect(await build()).toEqual({ ...second, ran: '' });

    process.env.NX_PLUGIN_CACHE = 'false';
    expect(await build()).toEqual({ ...second, ran: 'nodes dependencies' });
  });

  it('answers in this process once the worker is refused', async () => {
    await build();
    const inProcess = require(at('plugin.js'));
    const fallBack = vi.fn(async () => ({
      name: 'cached-plugin',
      createNodes: [
        '**/config.txt',
        async (files: string[]) =>
          inProcess.createNodes[1](files).map((r: unknown[]) => ['p', ...r]),
      ],
      createDependencies: async (context: unknown) =>
        inProcess.createDependencies(undefined, context),
    }));
    const plugin = await load(fallBack as any);
    // The worker exits before Nx can connect to it.
    process.env.NODE_OPTIONS = `--require ${at('missing.js')}`;

    // createNodes is cached, so only createDependencies needs a worker, and it
    // reads state that createNodes leaves.
    expect(await build(plugin, { changed: { root: 'a' } })).toEqual({
      name: 'first',
      source: 'first',
      ran: 'nodes dependencies',
    });
    expect(fallBack).toHaveBeenCalledTimes(1);
  });
});
