import type { MockedFunction, MockInstance } from 'vitest';

vi.unmock('./project-graph');
vi.mock('../daemon/client', () => ({
  daemonClient: {
    enabled: vi.fn(() => true),
    getProjectGraphAndSourceMaps: vi.fn(),
    reset: vi.fn(),
    warnIfDisabledByMarker: vi.fn(),
  },
}));
vi.mock('../daemon/tmp-dir', () => ({
  markDaemonAsDisabled: vi.fn(),
  writeDaemonLogs: vi.fn(() => '/tmp/daemon.log'),
}));
vi.mock('../native', async () => ({
  ...(await vi.importActual('../native')),
  disableDaemonForThisProcess: vi.fn(),
}));
vi.mock('../daemon/sandbox-socket-hint', () => ({
  sandboxSocketHint: () => ['<hint>'],
}));
vi.mock('../utils/is-sandbox', () => ({ isSandbox: vi.fn() }));

import { daemonClient } from '../daemon/client';
import { markDaemonAsDisabled } from '../daemon/tmp-dir';
import { disableDaemonForThisProcess } from '../native';
import { isSandbox } from '../utils/is-sandbox';
import { output } from '../utils/output';
import * as projectGraph from './project-graph';

const mockIsSandbox = isSandbox as MockedFunction<typeof isSandbox>;
const mockGetGraph =
  daemonClient.getProjectGraphAndSourceMaps as MockedFunction<any>;
const mockReset = daemonClient.reset as MockedFunction<any>;

const internalDaemonError = () =>
  Object.assign(new Error('daemon blew up'), { internalDaemonError: true });

/**
 * Everything this suite asserts happens before the daemonless fallback, which
 * runs for real against no workspace. Its outcome is not the contract here.
 */
const buildAndIgnoreFallback = () =>
  projectGraph.createProjectGraphAndSourceMapsAsync().catch(() => {});

describe('daemon disable on an internal daemon error', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(output, 'warn').mockImplementation(() => {});
    mockGetGraph.mockRejectedValue(internalDaemonError());
  });

  afterEach(() => vi.restoreAllMocks());

  // `enabled()` memoizes on `_enabled`, and both disables are only read while
  // that is undefined. Without the reset, neither the in-memory disable nor
  // the on-disk marker reaches the client that already answered, so every
  // later daemon consumer in this process starts the daemon again and waits out
  // the full connect budget under a warning saying it is off.
  it.each([true, false])(
    'clears the memoized enabled() so the disable takes effect (sandboxed: %s)',
    async (sandboxed: boolean) => {
      mockIsSandbox.mockReturnValue(sandboxed);

      await buildAndIgnoreFallback();

      expect(mockReset).toHaveBeenCalled();
    }
  );

  it('leaves no on-disk marker when a sandbox is what refused', async () => {
    // The marker follows the checkout into an ordinary terminal and only
    // `nx reset` clears it, so one blocked command would turn the daemon off
    // everywhere -- including after the user did what Nx told them to do.
    mockIsSandbox.mockReturnValue(true);

    await buildAndIgnoreFallback();

    expect(disableDaemonForThisProcess).toHaveBeenCalledWith('daemon blew up');
    expect(markDaemonAsDisabled).not.toHaveBeenCalled();
  });

  // The marker alone would not stop this process under NX_DAEMON=true, which
  // overrides it.
  it('writes the marker and disables this process outside a sandbox', async () => {
    mockIsSandbox.mockReturnValue(false);

    await buildAndIgnoreFallback();

    expect(markDaemonAsDisabled).toHaveBeenCalledWith('daemon blew up');
    expect(disableDaemonForThisProcess).toHaveBeenCalledWith('daemon blew up');
  });

  it('leaves no on-disk marker for a transient failure', async () => {
    mockIsSandbox.mockReturnValue(false);
    mockGetGraph.mockRejectedValue(
      Object.assign(internalDaemonError(), { transientDaemonError: true })
    );
    const warn = output.warn as MockedFunction<typeof output.warn>;

    await buildAndIgnoreFallback();

    expect(disableDaemonForThisProcess).toHaveBeenCalledWith('daemon blew up');
    expect(markDaemonAsDisabled).not.toHaveBeenCalled();
    expect(warn.mock.calls[0][0].bodyLines).toContain(
      'Nx Daemon is disabled for this command.'
    );
  });

  describe('the line that says how long the daemon stays off', () => {
    const untilReset =
      'Nx Daemon is going to be disabled until you run "nx reset".';
    const thisCommand = 'Nx Daemon is disabled for this command.';
    const bodyOf = (spy: MockInstance) => spy.mock.calls[0][0].bodyLines;

    beforeEach(() => mockIsSandbox.mockReturnValue(false));
    afterEach(() => vi.unstubAllEnvs());

    it('says until nx reset when the marker will be read', async () => {
      vi.stubEnv('NX_DAEMON', undefined);

      await buildAndIgnoreFallback();

      expect(bodyOf(output.warn as unknown as MockInstance)).toContain(
        untilReset
      );
    });

    // NX_DAEMON=true overrides the marker, so the next command uses the daemon.
    it('says this command under NX_DAEMON=true', async () => {
      vi.stubEnv('NX_DAEMON', 'true');

      await buildAndIgnoreFallback();

      const body = bodyOf(output.warn as unknown as MockInstance);
      expect(body).toContain(thisCommand);
      expect(body).not.toContain(untilReset);
      expect(markDaemonAsDisabled).toHaveBeenCalledWith('daemon blew up');
    });

    it.each([
      ['true', thisCommand],
      [undefined, untilReset],
    ])(
      'matches for the inotify limit (NX_DAEMON: %s)',
      async (env, expected) => {
        vi.stubEnv('NX_DAEMON', env);
        const note = vi.spyOn(output, 'note').mockImplementation(() => {});
        mockGetGraph.mockRejectedValue(
          new Error('inotify_add_watch failed: ENOSPC')
        );

        await buildAndIgnoreFallback();

        expect(bodyOf(note)).toContain(expected);
        expect(markDaemonAsDisabled).toHaveBeenCalled();
        expect(disableDaemonForThisProcess).toHaveBeenCalled();
        expect(mockReset).toHaveBeenCalled();
      }
    );
  });
});

describe('a daemon that is already disabled', () => {
  afterEach(() => vi.restoreAllMocks());

  it('reports a disable that came from the on-disk marker', async () => {
    vi.clearAllMocks();
    (daemonClient.enabled as MockedFunction<any>).mockReturnValueOnce(false);

    await buildAndIgnoreFallback();

    expect(daemonClient.warnIfDisabledByMarker).toHaveBeenCalled();
    expect(mockGetGraph).not.toHaveBeenCalled();
  });
});

describe('daemon disable on a refused daemon socket', () => {
  let stdout: MockInstance<typeof process.stdout.write>;
  let stderr: MockInstance<typeof process.stderr.write>;

  beforeEach(() => {
    vi.clearAllMocks();
    stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    mockGetGraph.mockRejectedValue(
      Object.assign(new Error('connect EPERM /tmp/.nx/d.sock'), {
        daemonPermissionError: true,
      })
    );
  });

  afterEach(() => vi.restoreAllMocks());

  // The daemonless build globs through the daemon client, which would start
  // the daemon again and throw the same refusal.
  it('disables the daemon for this process only', async () => {
    await buildAndIgnoreFallback();

    expect(disableDaemonForThisProcess).toHaveBeenCalledWith(
      'connect EPERM /tmp/.nx/d.sock'
    );
    expect(mockReset).toHaveBeenCalled();
    expect(markDaemonAsDisabled).not.toHaveBeenCalled();
  });

  // The command still succeeds, so its own output on stdout must stay parseable
  it('prints the notice on stderr, leaving stdout to the command', async () => {
    await buildAndIgnoreFallback();

    const written = (spy: MockInstance) => spy.mock.calls.join('');
    expect(written(stderr)).toContain('Continuing without the daemon');
    expect(written(stdout)).not.toContain('Continuing without the daemon');
  });
});
