import { spawn } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const native = join(__dirname, '../src/native');
const binding = readdirSync(native).find((file) => file.endsWith('.node'));

describe.skipIf(process.platform === 'win32')('nxrs', () => {
  let packageDirectory: string;

  // Stands in for the installed `@nx/nx-<platform>` package.
  beforeAll(() => {
    packageDirectory = realpathSync(mkdtempSync(join(tmpdir(), 'nxrs-')));
    copyFileSync(join(native, binding), join(packageDirectory, binding));
  });

  afterEach(() => rmSync(join(packageDirectory, 'nx'), { force: true }));
  afterAll(() => rmSync(packageDirectory, { recursive: true, force: true }));

  function addBinary(script: string) {
    const binary = join(packageDirectory, 'nx');
    writeFileSync(binary, `#!/bin/sh\n${script}\n`);
    chmodSync(binary, 0o755);
  }

  function nxrs(args: string[] = [], onOutput?: (pid: number) => void) {
    const child = spawn(
      process.execPath,
      [
        '--conditions=@nx/nx-source',
        '--require',
        'ts-node/register',
        join(__dirname, 'nxrs.ts'),
        ...args,
      ],
      {
        env: {
          ...process.env,
          NX_NATIVE_EXPERIMENT: 'false',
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

  it('passes SIGTERM to the binary and ends with it', async () => {
    addBinary(
      "trap 'echo stopped; exit 9' TERM; echo ready; while :; do sleep 0.1; done"
    );
    let signalled = false;
    const { code, text } = await nxrs([], (pid) => {
      if (!signalled) process.kill(pid, 'SIGTERM');
      signalled = true;
    });
    expect(text).toContain('stopped');
    expect(code).toBe(9);
  });

  it('ends with the signal that ended the binary', async () => {
    addBinary('kill -TERM $$');
    expect((await nxrs()).signal).toBe('SIGTERM');
  });

  it('says when there is no binary', async () => {
    const { code, text } = await nxrs();
    expect(text).toContain('has no native CLI');
    expect(code).toBe(1);
  });
});
