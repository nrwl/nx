import {
  importUltracacheConfigurations,
  importUltracacheConfigurationFiles,
  loadUltracacheConfigurationsForRun,
  openUltracacheConfigurations,
} from './store';
import { workspaceRoot } from '../utils/workspace-root';

const store = vi.hoisted(() => ({
  importEntries: vi.fn(),
  importFiles: vi.fn(),
  get: vi.fn(),
  getVersion: vi.fn(),
}));
const cloud = vi.hoisted(() => ({
  loadCloudClient: vi.fn(),
  fetchUltracacheConfigurations: vi.fn(),
}));

const UltracacheConfigurationStore = vi.hoisted(() =>
  vi.fn(function () {
    return store;
  })
);
const lock = vi.hoisted(() => ({
  tryLock: vi.fn(() => true),
  wait: vi.fn(async () => {}),
  unlock: vi.fn(),
}));
vi.mock('../native', () => ({
  UltracacheConfigurationStore,
  IS_WASM: false,
  FileLock: vi.fn(function () {
    return lock;
  }),
}));
vi.mock('./fetch', () => ({
  loadCloudClient: cloud.loadCloudClient,
  fetchUltracacheConfigurations: cloud.fetchUltracacheConfigurations,
}));
vi.mock('../utils/git-utils', () => ({ getLatestCommitSha: () => 'head' }));
vi.mock('../utils/db-connection', () => ({
  getDbConnection: () => 'db',
  sharedWorkspaceDataDirectory: () => '/workspace-data',
}));
vi.mock('../utils/nx-cloud-utils', () => ({
  isNxCloudConfigured: () => true,
}));
const warn = vi.hoisted(() => vi.fn());
vi.mock('../utils/output', () => ({ output: { warn } }));
vi.mock('../utils/logger', () => ({ logger: { verbose: vi.fn() } }));

describe('loadUltracacheConfigurationsForRun', () => {
  afterEach(() => vi.unstubAllEnvs());

  const nxJson = {} as any;
  /** A run that opted in, stated explicitly so the machine's env cannot. */
  const optedIn = (overrides: Record<string, unknown> = {}) => ({
    NX_CLOUD_USE_ULTRACACHE: 'true',
    ...overrides,
  });
  /** A stored set for HEAD. */
  const stored = () => ({
    commit: 'head',
    resolution: {
      fetchedAt: 0,
      requestedCommit: 'head',
      tasks: 1,
    },
  });
  const coded = (code: string, message = code) =>
    Object.assign(new Error(message), { code });

  beforeEach(() => {
    vi.stubEnv('CI', 'true');
    vi.clearAllMocks();
    store.get.mockReset();
    store.importEntries.mockReset();
    store.get.mockReturnValue(null);
    cloud.loadCloudClient.mockResolvedValue({});
    cloud.fetchUltracacheConfigurations.mockResolvedValue({
      configurations: {},
    });
  });

  it('does nothing for a run that opted out', async () => {
    expect(
      await loadUltracacheConfigurationsForRun(
        nxJson,
        {},
        optedIn({ NX_CLOUD_USE_ULTRACACHE: 'false' })
      )
    ).toBeNull();
    expect(cloud.loadCloudClient).not.toHaveBeenCalled();
    expect(cloud.fetchUltracacheConfigurations).not.toHaveBeenCalled();
  });

  it('fetches for a run that says nothing', async () => {
    await loadUltracacheConfigurationsForRun(
      nxJson,
      {},
      optedIn({ NX_CLOUD_USE_ULTRACACHE: undefined })
    );
    expect(cloud.fetchUltracacheConfigurations).toHaveBeenCalled();
  });

  it('serves the stored set with a client that predates task defaults', async () => {
    const set = stored();
    store.get.mockReturnValue(set);
    expect(
      await loadUltracacheConfigurationsForRun(nxJson, {}, optedIn())
    ).toEqual({
      status: 'cached',
      configurations: set,
    });
    expect(store.get).toHaveBeenCalledWith('head');
    expect(cloud.fetchUltracacheConfigurations).not.toHaveBeenCalled();
  });

  it('reads fresh task defaults for every run that uses the same stored set', async () => {
    const configurations = stored();
    store.get.mockReturnValue(configurations);
    const resolve = () => ({ includeUnstableFiles: false });
    const readUltracacheTaskDefaults = vi
      .fn()
      .mockResolvedValueOnce(resolve)
      .mockResolvedValueOnce(undefined);
    cloud.loadCloudClient.mockResolvedValue({ readUltracacheTaskDefaults });

    const load = () =>
      loadUltracacheConfigurationsForRun(nxJson, {}, optedIn());
    expect(await load()).toEqual({
      status: 'cached',
      configurations,
      taskDefaults: resolve,
    });
    expect(await load()).toEqual({ status: 'cached', configurations });
    expect(readUltracacheTaskDefaults.mock.calls).toEqual([
      [{ workspaceRoot }],
      [{ workspaceRoot }],
    ]);
    expect(cloud.fetchUltracacheConfigurations).not.toHaveBeenCalled();
  });

  it('keeps task defaults when a first run has no recordings', async () => {
    const resolve = () => ({ includeUnstableFiles: true });
    cloud.loadCloudClient.mockResolvedValue({
      readUltracacheTaskDefaults: async () => resolve,
    });
    cloud.fetchUltracacheConfigurations.mockRejectedValueOnce(
      coded('NO_CONFIGURATIONS')
    );
    expect(
      await loadUltracacheConfigurationsForRun(nxJson, {}, optedIn())
    ).toMatchObject({
      status: 'skipped',
      reason: 'no-configurations',
      taskDefaults: resolve,
    });
    expect(cloud.loadCloudClient).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
  });

  it('keeps recordings when reading task defaults fails', async () => {
    cloud.loadCloudClient.mockResolvedValue({
      readUltracacheTaskDefaults: vi
        .fn()
        .mockRejectedValue(new Error('unavailable')),
    });
    const configurations = stored();
    store.importEntries.mockReturnValue(configurations);
    expect(
      await loadUltracacheConfigurationsForRun(nxJson, {}, optedIn())
    ).toEqual({
      status: 'fetched',
      configurations,
    });
  });

  it('imports what Nx Cloud read when no set is stored', async () => {
    const configurations = {
      'web:build': { commit: 'parent', inputs: ['apps/web/**'], outputs: [] },
    };
    cloud.fetchUltracacheConfigurations.mockResolvedValue({
      configurations,
    });
    const set = stored();
    store.importEntries.mockReturnValue(set);
    const result = await loadUltracacheConfigurationsForRun(
      nxJson,
      { accessToken: 't' },
      optedIn()
    );
    expect(cloud.loadCloudClient).toHaveBeenCalledTimes(1);
    expect(cloud.fetchUltracacheConfigurations).toHaveBeenCalledWith(
      { accessToken: 't' },
      cloud.loadCloudClient.mock.results[0].value
    );
    expect(store.importEntries).toHaveBeenCalledWith('head', configurations);
    expect(result).toEqual({ status: 'fetched', configurations: set });
  });

  it('imports the bundle in place for a normal fetch and through the Cloud export', async () => {
    const files = {
      commits: ['head'],
      updatedAt: 123,
      manifestPath: '/bundle/manifest.json',
      filesDirectory: '/bundle/files',
    };
    cloud.fetchUltracacheConfigurations.mockResolvedValue({ files });
    const set = stored();
    store.importFiles.mockReturnValue(set);
    await expect(
      loadUltracacheConfigurationsForRun(nxJson, {}, optedIn())
    ).resolves.toEqual({
      status: 'fetched',
      configurations: set,
    });
    expect(
      importUltracacheConfigurationFiles(
        'head',
        files.manifestPath,
        files.filesDirectory
      )
    ).toBe(set);
    expect(store.importFiles.mock.calls).toEqual([
      ['head', files.manifestPath, files.filesDirectory],
      ['head', files.manifestPath, files.filesDirectory],
    ]);
    expect(store.importEntries).not.toHaveBeenCalled();
  });

  it('fetches once under the lock, and uses a set another process stored meanwhile', async () => {
    lock.wait.mockClear();
    lock.unlock.mockClear();
    const set = stored();
    lock.tryLock.mockReturnValueOnce(false);
    // Missed before the lock; the holder stored one before releasing it.
    store.get.mockReturnValueOnce(null).mockReturnValueOnce(set);

    const outcome = await loadUltracacheConfigurationsForRun(
      nxJson,
      {},
      optedIn()
    );

    expect(outcome).toEqual({ status: 'cached', configurations: set });
    expect(lock.wait).toHaveBeenCalledTimes(1);
    expect(lock.unlock).toHaveBeenCalledTimes(1);
    expect(cloud.fetchUltracacheConfigurations).not.toHaveBeenCalled();
  });

  it('hashes natively when the read fails, with the reason its code gives', async () => {
    for (const [code, reason] of [
      ['ENOTFOUND', 'offline'],
      ['UNAUTHORIZED', 'unauthorized'],
      ['UNSUPPORTED_CLIENT', 'unsupported-client'],
      ['NO_CLOUD_CLIENT', 'no-cloud-client'],
    ]) {
      cloud.fetchUltracacheConfigurations.mockRejectedValueOnce(
        coded(code, 'x')
      );
      expect(
        await loadUltracacheConfigurationsForRun(nxJson, {}, optedIn())
      ).toEqual({
        status: 'skipped',
        reason,
        message: 'x',
      });
    }
    cloud.fetchUltracacheConfigurations.mockRejectedValueOnce(
      new Error('no code')
    );
    expect(
      await loadUltracacheConfigurationsForRun(nxJson, {}, optedIn())
    ).toMatchObject({
      reason: 'fetch-failed',
    });
  });

  it('hashes natively when nothing is stored and the fetch fails', async () => {
    store.get.mockReturnValue(null);
    cloud.fetchUltracacheConfigurations.mockRejectedValueOnce(
      coded('ENOTFOUND', 'x')
    );
    expect(
      await loadUltracacheConfigurationsForRun(nxJson, {}, optedIn())
    ).toEqual({
      status: 'skipped',
      reason: 'offline',
      message: 'x',
    });
    // Checked before and under the lock.
    expect(store.get.mock.calls).toEqual([['head'], ['head']]);
  });

  // Only reasons that point at misconfiguration warn on every run.
  it('warns for an unauthorized read but not when Nx Cloud has no set', async () => {
    cloud.fetchUltracacheConfigurations.mockRejectedValueOnce(
      coded('NO_CONFIGURATIONS')
    );
    expect(
      await loadUltracacheConfigurationsForRun(nxJson, {}, optedIn())
    ).toMatchObject({
      reason: 'no-configurations',
    });
    expect(warn).not.toHaveBeenCalled();

    cloud.fetchUltracacheConfigurations.mockRejectedValueOnce(
      coded('UNAUTHORIZED')
    );
    await loadUltracacheConfigurationsForRun(nxJson, {}, optedIn());
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('skips rather than throws when the store cannot be opened', async () => {
    UltracacheConfigurationStore.mockImplementationOnce(function () {
      throw new Error('database disk image is malformed');
    });
    expect(
      await loadUltracacheConfigurationsForRun(nxJson, {}, optedIn())
    ).toMatchObject({
      status: 'skipped',
      message: 'database disk image is malformed',
    });
    expect(cloud.fetchUltracacheConfigurations).not.toHaveBeenCalled();
  });

  it('skips when the store cannot write what Nx Cloud read', async () => {
    store.importEntries.mockImplementation(() => {
      throw coded('WRITE_FAILED', 'disk full');
    });
    expect(
      await loadUltracacheConfigurationsForRun(nxJson, {}, optedIn())
    ).toMatchObject({
      status: 'skipped',
      reason: 'write-failed',
    });
  });
});

describe('importUltracacheConfigurations', () => {
  it('stores what the Nx Cloud client read and returns the handle', () => {
    const handle = { commit: 'head' };
    store.importEntries.mockReturnValue(handle);
    const configurations = {
      'web:build': { commit: 'head', inputs: ['apps/web/**'], outputs: [] },
    };
    expect(importUltracacheConfigurations('head', configurations)).toBe(handle);
    expect(store.importEntries).toHaveBeenCalledWith('head', configurations);
  });
});

describe('openUltracacheConfigurations', () => {
  it('reopens the stored version by commit and fetch time', () => {
    const handle = { commit: 'head' };
    store.getVersion.mockReturnValue(handle);
    expect(openUltracacheConfigurations('head', 7)).toBe(handle);
    expect(store.getVersion).toHaveBeenCalledWith('head', 7);

    store.getVersion.mockReturnValue(null);
    expect(openUltracacheConfigurations('head', 8)).toBeNull();
  });
});
