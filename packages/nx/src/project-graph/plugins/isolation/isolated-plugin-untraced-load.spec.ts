import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawn } from 'child_process';
import { waitForSocketConnection } from '../../../utils/wait-for-socket-connection';
import { IsolatedPlugin } from './isolated-plugin';

const mocks = vi.hoisted(() => ({
  loadTraced: true,
  removeReadLog: vi.fn(),
}));

vi.mock('./plugin-cache-db', () => ({
  withPluginCache: (_use: unknown, fallback: unknown) => fallback,
}));

vi.mock('child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('child_process')>()),
  spawn: vi.fn(),
}));
vi.mock('../../../daemon/socket-utils', () => ({
  getPluginOsSocketPath: vi.fn(() => '/mock/socket/path'),
}));
vi.mock('../../../utils/installation-directory', () => ({
  getNxRequirePaths: vi.fn(() => ['/mock/require/path']),
}));
vi.mock('../../../utils/wait-for-socket-connection', () => ({
  waitForSocketConnection: vi.fn(),
}));
vi.mock('../resolve-plugin', () => ({
  resolveNxPlugin: vi.fn().mockResolvedValue({
    name: 'test-plugin',
    pluginPath: '/mock/plugin/path',
    shouldRegisterTSTranspiler: false,
  }),
}));
vi.mock('./read-tracing', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./read-tracing')>()),
  isReadTracingEnabled: () => true,
  traceWorkerCommand: (command: { env: NodeJS.ProcessEnv }) => ({
    ...command,
    logPath: '/log',
  }),
  hostValuesForTracedWorker: async () => ({}),
  removeReadLog: mocks.removeReadLog,
}));
vi.mock('./evaluation-cache', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./evaluation-cache')>()),
  startStamp: () => 1n,
  readLoadTrace: () =>
    mocks.loadTraced
      ? {
          reads: [],
          listings: [],
          probes: [],
          writes: [],
          spawned: false,
          loaded: [],
        }
      : null,
  LoadResultCache: class {
    lookup() {
      return null;
    }
    store() {}
  },
  EvaluationCache: class {
    canCarryForward() {
      return false;
    }
    async lookup() {
      return null;
    }
    async store() {
      return false;
    }
    forget() {}
  },
}));

const noEnv = { names: [], all: false };

describe('an isolated plugin whose load went untraced', () => {
  beforeEach(() => {
    const worker = Object.assign(new EventEmitter(), {
      pid: 4242,
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      unref: () => {},
      kill: () => true,
    });
    vi.mocked(spawn).mockReturnValue(worker as any);
    vi.mocked(waitForSocketConnection).mockResolvedValue(
      Object.assign(new EventEmitter(), {
        unref: () => {},
        end: () => {},
        destroy: () => {},
      }) as any
    );
    vi.spyOn(
      IsolatedPlugin.prototype as any,
      'registerProcessMetrics'
    ).mockReturnValue(undefined);
    vi.spyOn(
      IsolatedPlugin.prototype as any,
      'sendLoadMessage'
    ).mockResolvedValue({
      name: 'test-plugin',
      createNodesPattern: '**/config.js',
      envReads: noEnv,
    });
  });
  afterEach(() => {
    mocks.loadTraced = true;
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  async function bypassedPluginCaches(): Promise<boolean> {
    const plugin = await IsolatedPlugin.load('test-plugin', '/root');
    vi.spyOn(plugin as any, 'ensureAlive').mockResolvedValue(undefined);
    const sendRequest = vi
      .spyOn(plugin as any, 'sendRequest')
      .mockResolvedValue({ success: true, result: [], envReads: noEnv });
    await plugin.createNodes![1](['a/config.js'], {
      nxJsonConfiguration: {},
      workspaceRoot: '/root',
    } as any);
    return (sendRequest.mock.lastCall![1] as { bypassPluginCaches: boolean })
      .bypassPluginCaches;
  }

  it('turns plugin caches off while it has nothing to carry forward', async () => {
    expect(await bypassedPluginCaches()).toBe(true);
  });

  it('keeps plugin caches on, since none of its calls can be cached', async () => {
    mocks.loadTraced = false;

    expect(await bypassedPluginCaches()).toBe(false);
    expect(mocks.removeReadLog).toHaveBeenCalledWith('/log');
  });
});
