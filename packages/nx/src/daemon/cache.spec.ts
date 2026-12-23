import type { Mock } from 'vitest';
import { readJsonFile } from '../utils/fileutils';
import { nativeExperimentEnabled } from '../native-bindings';
import { nxVersion } from '../utils/versions';
import { readDaemonProcessJsonCache } from './cache';
import {
  DaemonMismatchError,
  DaemonModeMismatchError,
  VersionMismatchError,
} from './client/daemon-socket-messenger';

vi.mock('./tmp-dir', () => ({ DAEMON_DIR_FOR_CURRENT_WORKSPACE: '/tmp/d' }));
vi.mock('../utils/fileutils', async () => ({
  ...(await vi.importActual('../utils/fileutils')),
  readJsonFile: vi.fn(),
}));
vi.mock('../native-bindings', async () => ({
  ...(await vi.importActual('../native-bindings')),
  nativeExperimentEnabled: vi.fn(),
}));

describe('readDaemonProcessJsonCache', () => {
  const daemonJson = (nativeExperiment: boolean) => ({
    processId: 1,
    socketPath: '/tmp/s/d.sock',
    nxVersion,
    nativeExperiment,
  });

  it.each([true, false])(
    'returns a daemon started in the mode this client asks for (%s)',
    (mode) => {
      (nativeExperimentEnabled as Mock).mockReturnValue(mode);
      (readJsonFile as Mock).mockReturnValue(daemonJson(mode));

      expect(readDaemonProcessJsonCache()).toEqual(daemonJson(mode));
    }
  );

  it.each([true, false])(
    'refuses a daemon started on the other side of NX_NATIVE_EXPERIMENT (client %s)',
    (mode) => {
      (nativeExperimentEnabled as Mock).mockReturnValue(mode);
      (readJsonFile as Mock).mockReturnValue(daemonJson(!mode));

      expect(() => readDaemonProcessJsonCache()).toThrow(
        new DaemonModeMismatchError(!mode)
      );
      expect(() => readDaemonProcessJsonCache()).toThrow(
        `NX_NATIVE_EXPERIMENT=${!mode}`
      );
      expect(() => readDaemonProcessJsonCache()).toThrow(DaemonMismatchError);
      expect(() => readDaemonProcessJsonCache()).not.toThrow(
        VersionMismatchError
      );
    }
  );

  it('treats a daemon file written before the flag as started without it', () => {
    const { nativeExperiment: _, ...legacy } = daemonJson(false);
    (readJsonFile as Mock).mockReturnValue(legacy);

    (nativeExperimentEnabled as Mock).mockReturnValue(false);
    expect(readDaemonProcessJsonCache()).toEqual(legacy);

    (nativeExperimentEnabled as Mock).mockReturnValue(true);
    expect(() => readDaemonProcessJsonCache()).toThrow(
      new DaemonModeMismatchError(false)
    );
  });

  it('reports a different Nx version as a version change', () => {
    (nativeExperimentEnabled as Mock).mockReturnValue(false);
    (readJsonFile as Mock).mockReturnValue({
      ...daemonJson(true),
      nxVersion: '0.0.0-other',
    });

    let thrown: unknown;
    try {
      readDaemonProcessJsonCache();
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(VersionMismatchError);
    expect(thrown).toBeInstanceOf(DaemonMismatchError);
    expect(thrown).not.toBeInstanceOf(DaemonModeMismatchError);
    expect((thrown as Error).message).toContain('Nx version changed');
  });
});
