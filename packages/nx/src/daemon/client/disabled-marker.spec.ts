import type { Mock } from 'vitest';

vi.mock('../tmp-dir', async () => ({
  ...(await vi.importActual('../tmp-dir')),
  readDaemonDisabledMarker: vi.fn(),
}));
vi.mock('../../native', async () => ({
  ...(await vi.importActual('../../native')),
  isDaemonDisabledForThisProcess: vi.fn(),
}));
vi.mock('../../utils/is-ci', () => ({ isCI: () => false }));
vi.mock('../is-nx-version-mismatch', () => ({
  isNxVersionMismatch: () => false,
}));
// Keeps `isDocker()` false when the suite itself runs in a container.
vi.mock('node:fs', async () => {
  const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
  const hidden = ['/.dockerenv', '/proc/self/cgroup'];
  const hide =
    (fn: (...args: any[]) => any) =>
    (path: unknown, ...rest: unknown[]) => {
      if (hidden.includes(path as string)) {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      }
      return fn(path, ...rest);
    };
  return {
    ...actual,
    statSync: hide(actual.statSync),
    readFileSync: hide(actual.readFileSync),
  };
});

import { output } from '../../utils/output';
import { isDaemonDisabledForThisProcess } from '../../native';
import { readDaemonDisabledMarker } from '../tmp-dir';
import { TsDaemonClient } from './ts-client';
import { resetDisabledMarkerWarningForTesting } from './enablement';

const mockDisabledForProcess = isDaemonDisabledForThisProcess as Mock;
const mockMarker = readDaemonDisabledMarker as Mock;

const ENV_KEYS = ['NX_DAEMON', 'NX_TASK_TARGET_PROJECT'] as const;

function createClient() {
  const client = new TsDaemonClient();
  (client as unknown as { nxJson: object }).nxJson = {};
  return client;
}

describe('the on-disk daemon disabled marker', () => {
  let warn: Mock;
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    resetDisabledMarkerWarningForTesting();
    mockDisabledForProcess.mockReturnValue(false);
    mockMarker.mockReturnValue(undefined);
    warn = vi.spyOn(output, 'warn').mockImplementation(() => {}) as Mock;
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = savedEnv[key];
      }
    }
    vi.restoreAllMocks();
  });

  it('leaves the daemon enabled when there is no marker', () => {
    expect(createClient().enabled()).toBe(true);
    expect(warn).not.toHaveBeenCalled();
  });

  it('disables the daemon and says why and how to clear it', () => {
    mockMarker.mockReturnValue(
      'Unable to connect to the daemon process.\n\nMessages from the log:\n...'
    );
    const client = createClient();

    expect(client.enabled()).toBe(false);
    client.warnIfDisabledByMarker();

    expect(warn).toHaveBeenCalledTimes(1);
    const { title, bodyLines } = warn.mock.calls[0][0];
    expect(title).toContain('Nx Daemon is disabled');
    expect(bodyLines).toEqual([
      'Reason: Unable to connect to the daemon process.',
      expect.stringContaining('nx reset --only-daemon'),
    ]);
  });

  it('warns once per process', () => {
    mockMarker.mockReturnValue('daemon blew up');

    const client = createClient();
    client.warnIfDisabledByMarker();
    client.reset();
    client.warnIfDisabledByMarker();
    createClient().warnIfDisabledByMarker();

    expect(warn).toHaveBeenCalledTimes(1);
  });

  // `nx reset` reads enabled() on its way to clearing the marker.
  it('prints nothing from enabled() alone', () => {
    mockMarker.mockReturnValue('daemon blew up');

    expect(createClient().enabled()).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });

  // A task's stderr is cached and replayed with its output.
  it('stays quiet inside a task', () => {
    mockMarker.mockReturnValue('daemon blew up');
    process.env.NX_TASK_TARGET_PROJECT = 'app';
    const client = createClient();

    expect(client.enabled()).toBe(false);
    client.warnIfDisabledByMarker();
    expect(warn).not.toHaveBeenCalled();
  });

  it('is overridden by NX_DAEMON=true', () => {
    mockMarker.mockReturnValue('daemon blew up');
    process.env.NX_DAEMON = 'true';
    const client = createClient();

    expect(client.enabled()).toBe(true);
    client.warnIfDisabledByMarker();
    expect(warn).not.toHaveBeenCalled();
  });

  // Otherwise the command that just failed against the daemon starts it again.
  it('does not let NX_DAEMON=true override a disable for this process', () => {
    mockDisabledForProcess.mockReturnValue(true);
    process.env.NX_DAEMON = 'true';
    const client = createClient();

    expect(client.enabled()).toBe(false);
    client.warnIfDisabledByMarker();
    expect(warn).not.toHaveBeenCalled();
  });
});
