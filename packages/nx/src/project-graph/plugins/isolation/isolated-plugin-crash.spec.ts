import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IsolatedPlugin } from './isolated-plugin';

describe('a plugin whose createNodes fails in its worker', () => {
  let root: string;
  let plugin: IsolatedPlugin;
  const calls = () =>
    readFileSync(join(root, 'calls'), 'utf8').trim().split('\n');

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'nx-plugin-crash-'));
    writeFileSync(join(root, 'nx.json'), '{}');
    writeFileSync(join(root, 'package.json'), '{"name":"crash-test"}');
    writeFileSync(
      join(root, 'plugin.js'),
      `const { appendFileSync } = require('fs');
      const log = (call) => appendFileSync(__dirname + '/calls', call + '\\n');
      exports.name = 'crash';
      let state = 'no state';
      exports.createNodes = ['**/*.conf', ([configFile]) => {
        log('createNodes');
        if (configFile === 'crash.conf') process.exit(3);
        state = configFile;
        throw new Error('broken config');
      }];
      exports.createDependencies = () => {
        log('createDependencies with ' + state);
        return [];
      };`
    );
    plugin = await IsolatedPlugin.load('./plugin.js', root);
  });
  afterEach(() => {
    plugin.shutdown();
    // Windows cannot delete the worker's working directory until it exits.
    rmSync(root, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 200,
    });
  });

  const createNodes = (configFile: string) =>
    plugin.createNodes![1]([configFile], {
      nxJsonConfiguration: {},
      workspaceRoot: root,
    });
  const crash = () =>
    expect(createNodes('crash.conf')).rejects.toThrow('exited unexpectedly');

  it('runs createDependencies in a new worker without repeating a createNodes that killed the last one', async () => {
    await crash();

    expect(await plugin.createDependencies!({} as any)).toEqual([]);

    expect(calls()).toEqual([
      'createNodes',
      'createDependencies with no state',
    ]);
  });

  it('repeats a createNodes that only threw when Nx replaces the worker', async () => {
    await expect(createNodes('broken.conf')).rejects.toThrow();
    await (plugin as any).restartWorker();

    expect(await plugin.createDependencies!({} as any)).toEqual([]);

    expect(calls()).toEqual([
      'createNodes',
      'createNodes',
      'createDependencies with broken.conf',
    ]);
  });

  it('fails a request at once while no worker is running', async () => {
    await crash();

    await expect(
      (plugin as any).sendRequest('createDependencies', { context: {} })
    ).rejects.toThrow('is not running');
    expect((plugin as any).pendingCount).toBe(0);
  });
});
