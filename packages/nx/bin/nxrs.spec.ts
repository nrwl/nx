import { spawn } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const native = join(__dirname, '../src/native-bindings');
const binding = readdirSync(native).find((file) => file.endsWith('.node'));

describe.skipIf(process.platform === 'win32').each([
  // Node 20 lacks it.
  ...(process.execve ? [{ mode: 'execve', hasExecve: true }] : []),
  { mode: 'spawn', hasExecve: false },
])('nxrs through $mode', ({ hasExecve }) => {
  let packageDirectory: string;
  let withoutExecve: string;

  // Stands in for the installed `@nx/nx-<platform>` package.
  beforeAll(() => {
    packageDirectory = realpathSync(mkdtempSync(join(tmpdir(), 'nxrs-')));
    copyFileSync(join(native, binding), join(packageDirectory, binding));
    withoutExecve = join(packageDirectory, 'without-execve.cjs');
    writeFileSync(withoutExecve, 'process.execve = undefined;');
  });

  afterEach(() => {
    for (const binary of ['nx', 'nx.exe']) {
      rmSync(join(packageDirectory, binary), { force: true });
    }
  });
  afterAll(() => rmSync(packageDirectory, { recursive: true, force: true }));

  function addBinary(script: string) {
    const binary = join(packageDirectory, 'nx');
    writeFileSync(binary, `#!/bin/sh\n${script}\n`);
    chmodSync(binary, 0o755);
  }

  function nxrs(
    args: string[] = [],
    onOutput?: (pid: number) => void,
    preload?: string,
    nodeBin = ''
  ) {
    const child = spawn(
      process.execPath,
      [
        '--conditions=@nx/nx-source',
        '--require',
        'ts-node/register',
        ...(hasExecve ? [] : ['--require', withoutExecve]),
        ...(preload ? ['--require', preload] : []),
        join(__dirname, 'nxrs.ts'),
        ...args,
      ],
      {
        // Its own process group, like a command started from a shell.
        detached: true,
        env: {
          ...process.env,
          NX_NATIVE_EXPERIMENT: 'false',
          NX_NODE_BIN: nodeBin,
          NAPI_RS_NATIVE_LIBRARY_PATH: join(packageDirectory, binding),
          NX_NATIVE_FILE_CACHE_DIRECTORY: join(packageDirectory, 'cache'),
          TS_NODE_SKIP_PROJECT: 'true',
          TS_NODE_TRANSPILE_ONLY: 'true',
          TS_NODE_COMPILER_OPTIONS: JSON.stringify({
            module: 'commonjs',
            ignoreDeprecations: '6.0',
          }),
        },
      }
    );
    let text = '';
    child.stderr.on('data', (data) => (text += data));
    child.stdout.on('data', (data) => {
      text += data;
      onOutput?.(child.pid);
    });
    return new Promise<{
      code: number | null;
      signal: string | null;
      text: string;
    }>((resolve, reject) => {
      child.on('error', reject);
      child.on('close', (code, signal) => resolve({ code, signal, text }));
    });
  }

  it('runs the binary beside the binding with the experiment on', async () => {
    addBinary('echo "$0|$NX_NATIVE_EXPERIMENT|$#|$2"; exit 7');
    const { code, text } = await nxrs(['show', 'a b']);
    expect(text.trim()).toBe(`${join(packageDirectory, 'nx')}|true|2|a b`);
    expect(code).toBe(7);
  });

  it.each([
    { from: 'its own Node', nodeBin: '', expected: process.execPath },
    { from: 'the one the user set', nodeBin: '/my/node', expected: '/my/node' },
  ])('hands the binary $from', async ({ nodeBin, expected }) => {
    addBinary('echo "$NX_NODE_BIN"');
    const { text } = await nxrs([], undefined, undefined, nodeBin);
    expect(text.trim()).toBe(expected);
  });

  it('passes SIGTERM to the binary and ends with it', async () => {
    addBinary(
      "trap 'echo stopped; exit 9' TERM; echo ready; for i in 1 2 3 4 5 6 7 8 9; do sleep 0.1; done"
    );
    let signalled = false;
    const { code, text } = await nxrs([], (pid) => {
      if (!signalled) process.kill(pid, 'SIGTERM');
      signalled = true;
    });
    expect(text).toContain('stopped');
    expect(code).toBe(9);
  });

  it.runIf(!hasExecve)(
    'passes on a SIGTERM sent during the spawn',
    async () => {
      addBinary(
        "trap 'echo stopped; exit 9' TERM; echo ready; for i in 1 2 3 4 5 6 7 8 9; do sleep 0.1; done"
      );
      const slowSpawn = join(packageDirectory, 'slow-spawn.cjs');
      writeFileSync(
        slowSpawn,
        `const childProcess = require('child_process');
       const { spawn } = childProcess;
       childProcess.spawn = (...args) => {
         const child = spawn(...args);
         Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
         return child;
       };`
      );
      let signalled = false;
      const { code, text } = await nxrs(
        [],
        (pid) => {
          if (!signalled) process.kill(pid, 'SIGTERM');
          signalled = true;
        },
        slowSpawn
      );
      expect(text).toContain('stopped');
      expect(code).toBe(9);
    }
  );

  it('passes Ctrl+C to the binary once', async () => {
    // A shell trap would merge two quick signals into one.
    const script = join(packageDirectory, 'count.cjs');
    writeFileSync(
      script,
      `process.on('SIGINT', () => console.log('interrupted'));
       console.log('ready');
       setTimeout(() => process.exit(9), 500);`
    );
    addBinary(`exec "${process.execPath}" "${script}"`);
    let signalled = false;
    const { code, text } = await nxrs([], (pid) => {
      if (!signalled) process.kill(-pid, 'SIGINT');
      signalled = true;
    });
    expect(text.match(/interrupted/g)).toHaveLength(1);
    expect(code).toBe(9);
  });

  it.runIf(hasExecve)('stops on a SIGINT sent to it alone', async () => {
    addBinary(
      "trap 'echo stopped; exit 9' INT; echo ready; for i in 1 2 3 4 5 6 7 8 9; do sleep 0.1; done"
    );
    let signalled = false;
    const { code, text } = await nxrs([], (pid) => {
      if (!signalled) process.kill(pid, 'SIGINT');
      signalled = true;
    });
    expect(text).toContain('stopped');
    expect(code).toBe(9);
  });

  it('ends with the signal that ended the binary', async () => {
    addBinary('kill -TERM $$');
    expect((await nxrs()).signal).toBe('SIGTERM');
  });

  it('says when the binary cannot run', async () => {
    addBinary('exit 0');
    chmodSync(join(packageDirectory, 'nx'), 0o644);
    const { code, text } = await nxrs();
    expect(text).toContain('Could not start the native Nx CLI');
    expect(code).toBe(1);
  });

  it('starts the binary without a warning on Windows', async () => {
    addBinary('echo started');
    renameSync(join(packageDirectory, 'nx'), join(packageDirectory, 'nx.exe'));
    const onWindows = join(packageDirectory, 'on-windows.cjs');
    writeFileSync(
      onWindows,
      "Object.defineProperty(process, 'platform', { value: 'win32' });"
    );
    const { code, text } = await nxrs([], undefined, onWindows);
    expect(text.trim()).toBe('started');
    expect(code).toBe(0);
  });

  it('says when there is no binary', async () => {
    const { code, text } = await nxrs();
    expect(text).toContain('has no native CLI');
    expect(code).toBe(1);
  });
});
