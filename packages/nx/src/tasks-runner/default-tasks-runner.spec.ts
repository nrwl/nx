import {
  chmodSync,
  existsSync,
  mkdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import { join } from 'path';
import {
  defaultTasksRunner,
  RemoteCacheV2,
  type RemoteCache,
} from './default-tasks-runner';

const { root } = vi.hoisted(() => {
  const { mkdtempSync } = require('fs');
  const { tmpdir } = require('os');
  const { join } = require('path');
  return { root: mkdtempSync(join(tmpdir(), 'nx-remote-cache-v1-')) };
});

vi.mock('../utils/cache-directory', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../utils/cache-directory')>()),
  cacheDir: require('path').join(root, 'local-cache'),
}));

const native = vi.hoisted(() => ({ orchestrator: vi.fn() }));
vi.mock('./native-task-orchestrator', () => ({
  nativeOrchestratorEnabled: () => true,
  NativeTaskOrchestrator: function (this: unknown) {
    return native.orchestrator();
  },
}));

describe('defaultTasksRunner under the native orchestrator', () => {
  const run = (calls: string[]) =>
    defaultTasksRunner(
      [],
      {
        parallel: 3,
        lifeCycle: {
          startCommand: (total: number, discrete: number) => {
            calls.push(`start ${total} ${discrete}`);
          },
          endCommand: () => {
            calls.push('end');
          },
        },
      } as any,
      { taskGraph: { tasks: {}, dependencies: {}, roots: [] } } as any
    );

  it('starts and ends the command itself when the orchestrator throws first', async () => {
    native.orchestrator.mockImplementation(() => {
      throw new Error('no cache directory');
    });
    const calls: string[] = [];

    await expect(run(calls)).rejects.toThrow('no cache directory');

    expect(calls).toEqual(['start 3 3', 'end']);
  });

  it('leaves the command to an orchestrator that started it', async () => {
    native.orchestrator.mockImplementation(() => ({
      commandStarted: true,
      run: () => Promise.reject(new Error('failed after the start')),
    }));
    const calls: string[] = [];

    await expect(run(calls)).rejects.toThrow('failed after the start');

    expect(calls).toEqual([]);
  });
});

describe('RemoteCacheV2.fromCacheV1', () => {
  const cacheDirectory = join(root, 'remote');
  const hash = 'abc123';
  const entry = join(cacheDirectory, hash);
  const secret = join(root, 'secret');

  function v1Cache(unpack: () => void): RemoteCache {
    return {
      retrieve: async () => {
        unpack();
        return true;
      },
      store: async () => true,
    };
  }

  beforeEach(() => {
    rmSync(cacheDirectory, { recursive: true, force: true });
    mkdirSync(join(entry, 'outputs'), { recursive: true });
    writeFileSync(secret, 'SECRET=1');
    mkdirSync(join(secret + '-dir', 'dist'), { recursive: true });
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('reads code and terminal output from regular files', async () => {
    const cache = await RemoteCacheV2.fromCacheV1(
      v1Cache(() => {
        writeFileSync(join(entry, 'code'), '0');
        writeFileSync(join(entry, 'terminalOutputs'), 'built');
      })
    );

    expect(await cache.retrieve(hash, cacheDirectory)).toEqual({
      outputsPath: join(entry, 'outputs'),
      terminalOutput: 'built',
      code: 0,
    });
  });

  it('leaves the result a local hit replays in the entry when storing', async () => {
    writeFileSync(join(entry, '.nx-task-result'), '0\nbuilt');
    writeFileSync(join(entry, 'main.js'), 'main');
    const cache = await RemoteCacheV2.fromCacheV1(v1Cache(() => {}));

    await cache.store(hash, cacheDirectory, 'built', 0);

    expect(existsSync(join(entry, '.nx-task-result'))).toBe(true);
    expect(existsSync(join(entry, 'outputs', 'main.js'))).toBe(true);
  });

  it('treats a symlinked terminal output as a miss', async () => {
    const cache = await RemoteCacheV2.fromCacheV1(
      v1Cache(() => {
        writeFileSync(join(entry, 'code'), '0');
        symlinkSync(secret, join(entry, 'terminalOutputs'));
      })
    );

    expect(await cache.retrieve(hash, cacheDirectory)).toBeNull();
  });

  it('ignores a symlinked terminal output in the local cache directory', async () => {
    const localTerminalOutput = join(
      root,
      'local-cache',
      'terminalOutputs',
      hash
    );
    const cache = await RemoteCacheV2.fromCacheV1(
      v1Cache(() => {
        writeFileSync(join(entry, 'code'), '0');
        rmSync(localTerminalOutput, { force: true });
        symlinkSync(secret, localTerminalOutput);
      })
    );

    expect(await cache.retrieve(hash, cacheDirectory)).toEqual({
      outputsPath: join(entry, 'outputs'),
      terminalOutput: undefined,
      code: 0,
    });
  });

  it('keeps a valid result when a terminal output cannot be read', async () => {
    const localTerminalOutput = join(
      root,
      'local-cache',
      'terminalOutputs',
      hash
    );
    const cache = await RemoteCacheV2.fromCacheV1(
      v1Cache(() => {
        writeFileSync(join(entry, 'code'), '0');
        writeFileSync(join(entry, 'terminalOutputs'), 'built');
        rmSync(localTerminalOutput, { recursive: true, force: true });
        writeFileSync(localTerminalOutput, 'old');
        chmodSync(localTerminalOutput, 0);
      })
    );

    try {
      expect(await cache.retrieve(hash, cacheDirectory)).toEqual({
        outputsPath: join(entry, 'outputs'),
        terminalOutput: 'built',
        code: 0,
      });
    } finally {
      rmSync(localTerminalOutput, { force: true });
    }
  });

  it('falls back to the local terminal output when the remote one cannot be read', async () => {
    const localTerminalOutput = join(
      root,
      'local-cache',
      'terminalOutputs',
      hash
    );
    const cache = await RemoteCacheV2.fromCacheV1(
      v1Cache(() => {
        writeFileSync(join(entry, 'code'), '0');
        writeFileSync(join(entry, 'terminalOutputs'), 'built');
        chmodSync(join(entry, 'terminalOutputs'), 0);
        rmSync(localTerminalOutput, { recursive: true, force: true });
        writeFileSync(localTerminalOutput, 'old');
      })
    );

    expect(await cache.retrieve(hash, cacheDirectory)).toEqual({
      outputsPath: join(entry, 'outputs'),
      terminalOutput: 'old',
      code: 0,
    });
  });

  it('treats a symlinked code file as a miss', async () => {
    const cache = await RemoteCacheV2.fromCacheV1(
      v1Cache(() => {
        symlinkSync(secret, join(entry, 'code'));
        writeFileSync(join(entry, 'terminalOutputs'), 'built');
      })
    );

    expect(await cache.retrieve(hash, cacheDirectory)).toBeNull();
  });

  it('treats a symlinked outputs directory as a miss', async () => {
    const cache = await RemoteCacheV2.fromCacheV1(
      v1Cache(() => {
        writeFileSync(join(entry, 'code'), '0');
        writeFileSync(join(entry, 'terminalOutputs'), 'built');
        rmSync(join(entry, 'outputs'), { recursive: true });
        symlinkSync(secret + '-dir', join(entry, 'outputs'), 'dir');
      })
    );

    expect(await cache.retrieve(hash, cacheDirectory)).toBeNull();
  });
});
