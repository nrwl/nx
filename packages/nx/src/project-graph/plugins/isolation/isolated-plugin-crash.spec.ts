import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IsolatedPlugin } from './isolated-plugin';

describe('a plugin whose createNodes kills its worker', () => {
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
      exports.createNodes = ['**/*.conf', () => {
        log('createNodes');
        process.exit(3);
      }];
      exports.createDependencies = () => {
        log('createDependencies');
        return [];
      };`
    );
    plugin = await IsolatedPlugin.load('./plugin.js', root);
  });
  afterEach(() => {
    plugin.shutdown();
    rmSync(root, { recursive: true, force: true });
  });

  const crash = () =>
    expect(
      plugin.createNodes![1](['a.conf'], {
        nxJsonConfiguration: {},
        workspaceRoot: root,
      })
    ).rejects.toThrow('exited unexpectedly');

  it('runs createDependencies in a new worker without running createNodes again', async () => {
    await crash();

    expect(await plugin.createDependencies!({} as any)).toEqual([]);

    expect(calls()).toEqual(['createNodes', 'createDependencies']);
  });

  it('fails a request at once while no worker is running', async () => {
    await crash();

    await expect(
      (plugin as any).sendRequest('createDependencies', { context: {} })
    ).rejects.toThrow('is not running');
    expect((plugin as any).pendingCount).toBe(0);
  });
});
