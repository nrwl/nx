import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const writeNativeGraphCache = vi.hoisted(() => vi.fn());
vi.mock('../native-bindings', async () => ({
  ...(await vi.importActual('../native-bindings')),
  writeNativeGraphCache,
}));

describe('writeNativeCache', () => {
  let dataDirectory: string;

  beforeEach(() => {
    dataDirectory = mkdtempSync(join(tmpdir(), 'nx-deps-cache-native-'));
    vi.stubEnv('NX_WORKSPACE_DATA_DIRECTORY', dataDirectory);
    vi.resetModules();
    writeNativeGraphCache.mockReset();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    rmSync(dataDirectory, { recursive: true, force: true });
  });

  async function write() {
    const { logger } = await import('../utils/logger');
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const { writeNativeCache } = await import('./nx-deps-cache');
    await writeNativeCache({} as any, null, Date.now());
    return warn;
  }

  it('retries a write that fails', async () => {
    writeNativeGraphCache
      .mockRejectedValueOnce(new Error('EBUSY'))
      .mockResolvedValue(undefined);

    const warn = await write();

    expect(writeNativeGraphCache).toHaveBeenCalledTimes(2);
    expect(warn).not.toHaveBeenCalled();
  });

  it('continues without a cache when every write fails', async () => {
    writeNativeGraphCache.mockRejectedValue(new Error('ENOSPC'));

    const warn = await write();

    expect(writeNativeGraphCache).toHaveBeenCalledTimes(4);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('ENOSPC'));
  });
});
