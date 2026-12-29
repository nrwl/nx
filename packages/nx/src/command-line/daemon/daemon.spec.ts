const daemonClient = {
  warnIfDisabledByMarker: vi.fn(),
  startInBackground: vi.fn(async () => 123),
  stop: vi.fn(async () => {}),
  isServerAvailable: vi.fn(async () => true),
};

vi.mock('../../utils/handle-import', () => ({
  handleImport: vi.fn(async () => ({ daemonClient })),
}));
vi.mock('../../daemon/cache', () => ({
  getDaemonProcessIdSync: vi.fn(() => 123),
}));

import { output } from '../../utils/output';
import { daemonHandler } from './daemon';

describe('nx daemon', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(output, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => vi.restoreAllMocks());

  // A running daemon is not a daemon in use: the marker keeps clients off it.
  it.each([{ start: true }, {}])(
    'reports a marker that keeps clients off the daemon (%o)',
    async (args) => {
      await daemonHandler(args as any);

      expect(daemonClient.warnIfDisabledByMarker).toHaveBeenCalled();
    }
  );

  it('stays quiet about the marker when stopping', async () => {
    await daemonHandler({ stop: true } as any);

    expect(daemonClient.warnIfDisabledByMarker).not.toHaveBeenCalled();
  });
});
