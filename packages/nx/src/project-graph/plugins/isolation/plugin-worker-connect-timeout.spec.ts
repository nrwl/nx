import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { getPluginOsSocketPath } from '../../../daemon/socket-utils';
import { getPluginWorkerSocketId } from './isolated-plugin';

// Hands the plugin the callback of the worker's connect timeout.
const preload = `
  const { setTimeout } = globalThis;
  globalThis.setTimeout = (callback, ms, ...args) => {
    if (ms === 30_000) globalThis.connectTimeout = callback;
    return setTimeout(callback, ms, ...args);
  };
`;

// Blocks the worker until `unblock` exists, and has the timeout due by then.
const pluginSource = `
  const fs = require('fs');
  fs.writeFileSync(__dirname + '/blocked', '');
  setTimeout(globalThis.connectTimeout, 0);
  const lock = new Int32Array(new SharedArrayBuffer(4));
  do Atomics.wait(lock, 0, 0, 20);
  while (!fs.existsSync(__dirname + '/unblock'));
  exports.name = 'slow';
`;

describe('the connect timeout of a plugin worker that a slow import blocks', () => {
  let root: string;
  let socketPath: string;
  let worker: ChildProcess;
  let stderr: string;
  let exitCode: Promise<number | null>;

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'nx-plugin-timeout-'));
    writeFileSync(join(root, 'preload.js'), preload);
    writeFileSync(join(root, 'plugin.js'), pluginSource);
    socketPath = getPluginOsSocketPath(getPluginWorkerSocketId());
    const { NX_PLUGIN_NO_TIMEOUTS, ...env } = process.env;
    worker = spawn(
      process.execPath,
      [
        '--require',
        require.resolve('@swc-node/register'),
        '--require',
        join(root, 'preload.js'),
        join(__dirname, 'plugin-worker.ts'),
        socketPath,
        'slow',
        root,
        join(root, 'plugin.js'),
        '0',
      ],
      {
        cwd: root,
        env: {
          ...env,
          SWC_NODE_PROJECT: join(__dirname, '../../../../tsconfig.lib.json'),
        },
        stdio: ['ignore', 'ignore', 'pipe'],
      }
    );
    stderr = '';
    worker.stderr!.on('data', (chunk) => (stderr += chunk));
    exitCode = new Promise((resolve) => worker.once('close', resolve));
    while (!existsSync(join(root, 'blocked'))) {
      if (worker.exitCode !== null) throw new Error(stderr);
      await sleep(20);
    }
  });

  afterEach(async () => {
    worker.kill('SIGKILL');
    await exitCode;
    rmSync(root, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 200,
    });
  });

  const unblock = () => writeFileSync(join(root, 'unblock'), '');

  it('keeps a worker whose host connected during the import', async () => {
    const socket = connect(socketPath);
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('error', reject);
    });
    socket.on('error', () => {});
    unblock();
    socket.end();

    // How a worker exits when its host disconnects
    expect(await exitCode).toBe(0);
    expect(stderr).not.toContain('not connected to within');
  });

  it('stops a worker that no host connected to', async () => {
    unblock();

    expect(await exitCode).toBe(1);
    expect(stderr).toContain('not connected to within 30 seconds');
  });
});
