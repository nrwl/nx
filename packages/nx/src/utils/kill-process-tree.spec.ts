import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';

const native = vi.hoisted(() => ({
  wasm: false,
  killProcessTree: vi.fn(),
  killProcessTreeGraceful: vi.fn(async () => {}),
}));
vi.mock('../native-bindings', () => ({
  get IS_WASM() {
    return native.wasm;
  },
  killProcessTree: native.killProcessTree,
  killProcessTreeGraceful: native.killProcessTreeGraceful,
}));

import { killProcessTree, killProcessTreeGraceful } from './kill-process-tree';

describe('kill-process-tree', () => {
  afterEach(() => {
    native.wasm = false;
    vi.clearAllMocks();
  });

  it('should use the native killer outside WASM', async () => {
    killProcessTree(123, 'SIGINT');
    await killProcessTreeGraceful(456, 'SIGTERM', 100);

    expect(native.killProcessTree).toHaveBeenCalledWith(123, 'SIGINT');
    expect(native.killProcessTreeGraceful).toHaveBeenCalledWith(
      456,
      'SIGTERM',
      100
    );
  });

  describe.skipIf(process.platform === 'win32')('on WASM', () => {
    const children: ChildProcess[] = [];

    beforeEach(() => {
      native.wasm = true;
    });

    afterEach(() => {
      for (const child of children.splice(0)) {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL');
        }
      }
    });

    async function startChild(onTerm: 'exit' | 'ignore') {
      const child = spawn(
        process.execPath,
        [
          '-e',
          `process.on('SIGTERM', () => { ${onTerm === 'exit' ? 'process.exit(0)' : ''} });
          console.log('ready');
          setInterval(() => {}, 1000);`,
        ],
        { stdio: ['ignore', 'pipe', 'inherit'] }
      );
      children.push(child);
      await once(child.stdout!, 'data');
      return { child, exited: once(child, 'exit') };
    }

    it('should signal the root process', async () => {
      const { child, exited } = await startChild('ignore');

      killProcessTree(child.pid!, 'SIGKILL');

      expect(await exited).toEqual([null, 'SIGKILL']);
    });

    it('should wait for a process that exits on the signal', async () => {
      const { child, exited } = await startChild('exit');

      await killProcessTreeGraceful(child.pid!, 'SIGTERM', 5000);

      expect(await exited).toEqual([0, null]);
    });

    it('should SIGKILL a process that outlives the grace period', async () => {
      const { child, exited } = await startChild('ignore');

      await killProcessTreeGraceful(child.pid!, 'SIGTERM', 200);

      expect(await exited).toEqual([null, 'SIGKILL']);
    });

    it('should ignore a process that is already gone', async () => {
      const { child, exited } = await startChild('exit');
      child.kill('SIGKILL');
      await exited;

      expect(() => killProcessTree(child.pid!)).not.toThrow();
      await expect(killProcessTreeGraceful(child.pid!)).resolves.toBe(
        undefined
      );
    });
  });
});
