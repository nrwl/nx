import type { Mock } from 'vitest';
import { readJsonFile } from '../utils/fileutils';
import { nativeExperimentEnabled } from '../utils/native-experiment';
import { nxVersion } from '../utils/versions';
import { readDaemonProcessJsonCache } from './cache';
import { VersionMismatchError } from './client/daemon-socket-messenger';

vi.mock('./tmp-dir', () => ({ DAEMON_DIR_FOR_CURRENT_WORKSPACE: '/tmp/d' }));
vi.mock('../utils/fileutils', async () => ({
  ...(await vi.importActual('../utils/fileutils')),
  readJsonFile: vi.fn(),
}));
vi.mock('../utils/native-experiment', () => ({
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

      expect(() => readDaemonProcessJsonCache()).toThrow(VersionMismatchError);
    }
  );
});
