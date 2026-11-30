import { rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import {
  importUltracacheConfigurations,
  importUltracacheConfigurationFiles,
  loadUltracacheConfigurationsForRun,
  openUltracacheConfigurations,
} from './store';

const store = vi.hoisted(() => ({
  importEntries: vi.fn(),
  importFiles: vi.fn(),
  get: vi.fn(),
  getVersion: vi.fn(),
}));
const cloud = vi.hoisted(() => ({
  fetchUltracacheConfigurations: vi.fn(),
  readUltracachePipelineId: vi.fn(),
}));
const workspaceData = vi.hoisted(() => {
  const { mkdtempSync } = require('fs');
  const { tmpdir } = require('os');
  const { join } = require('path');
  return mkdtempSync(join(tmpdir(), 'ultracache-store-spec-'));
});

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
  fetchUltracacheConfigurations: cloud.fetchUltracacheConfigurations,
  readUltracachePipelineId: cloud.readUltracachePipelineId,
  loadCloudClient: async () => undefined,
}));
vi.mock('../utils/git-utils', () => ({ getLatestCommitSha: () => 'head' }));
vi.mock('../utils/db-connection', () => ({
  getDbConnection: () => 'db',
  sharedWorkspaceDataDirectory: () => workspaceData,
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
    store.getVersion.mockReset();
    store.getVersion.mockReturnValue(null);
    cloud.readUltracachePipelineId.mockResolvedValue(undefined);
    cloud.fetchUltracacheConfigurations.mockResolvedValue({
      configurations: {},
    });
    rmSync(join(workspaceData, 'ultracache-configuration-pipelines.json'), {
      force: true,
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

  it('serves the stored set without asking Nx Cloud', async () => {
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
    expect(cloud.fetchUltracacheConfigurations).toHaveBeenCalledWith(
      { accessToken: 't' },
      expect.any(Promise)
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

describe('loadUltracacheConfigurationsForRun across pipelines', () => {
  const optedIn = { NX_CLOUD_USE_ULTRACACHE: 'true' };
  const version = (fetchedAt: number) => ({
    commit: 'head',
    resolution: { fetchedAt, requestedCommit: 'head', tasks: 1 },
  });
  const load = () => loadUltracacheConfigurationsForRun({} as any, {}, optedIn);

  beforeEach(() => {
    vi.stubEnv('CI', 'true');
    vi.clearAllMocks();
    store.get.mockReset();
    store.getVersion.mockReset();
    store.importEntries.mockReset();
    rmSync(join(workspaceData, 'ultracache-configuration-pipelines.json'), {
      force: true,
    });
    cloud.fetchUltracacheConfigurations.mockResolvedValue({
      configurations: {},
    });
  });
  afterEach(() => vi.unstubAllEnvs());

  it("reuses the set within one pipeline and imports a new pipeline's own set at the same commit", async () => {
    const first = version(1);
    const second = version(2);
    store.importEntries.mockReturnValueOnce(first).mockReturnValueOnce(second);
    store.getVersion.mockImplementation((_commit: string, fetchedAt: number) =>
      fetchedAt === 1 ? first : fetchedAt === 2 ? second : null
    );
    // A set some earlier pipeline stored: never consulted with a pipeline id.
    store.get.mockReturnValue(version(0));

    cloud.readUltracachePipelineId.mockResolvedValue('pipeline-a');
    expect(await load()).toEqual({ status: 'fetched', configurations: first });
    expect(await load()).toEqual({ status: 'cached', configurations: first });

    cloud.readUltracachePipelineId.mockResolvedValue('pipeline-b');
    expect(await load()).toEqual({ status: 'fetched', configurations: second });
    expect(await load()).toEqual({ status: 'cached', configurations: second });

    expect(cloud.fetchUltracacheConfigurations).toHaveBeenCalledTimes(2);
    expect(store.get).not.toHaveBeenCalled();
  });

  it("keeps each pipeline's set when pipelines at one commit interleave", async () => {
    const sets = [version(1), version(2)];
    store.importEntries
      .mockReturnValueOnce(sets[0])
      .mockReturnValueOnce(sets[1]);
    store.getVersion.mockImplementation(
      (_commit: string, fetchedAt: number) => sets[fetchedAt - 1] ?? null
    );
    for (const pipelineId of ['a', 'b', 'a', 'b']) {
      cloud.readUltracachePipelineId.mockResolvedValue(pipelineId);
      await load();
    }
    expect(cloud.fetchUltracacheConfigurations).toHaveBeenCalledTimes(2);
  });

  it('fetches when the record file is unreadable', async () => {
    writeFileSync(
      join(workspaceData, 'ultracache-configuration-pipelines.json'),
      '{not json'
    );
    cloud.readUltracachePipelineId.mockResolvedValue('pipeline-a');
    store.importEntries.mockReturnValue(version(1));
    store.getVersion.mockReturnValue(version(1));
    expect(await load()).toMatchObject({ status: 'fetched' });
    expect(await load()).toMatchObject({ status: 'cached' });
  });

  it('fetches again when the recorded set is no longer stored', async () => {
    cloud.readUltracachePipelineId.mockResolvedValue('pipeline-a');
    store.importEntries.mockReturnValue(version(1));
    await load();
    store.getVersion.mockReturnValue(null);
    expect(await load()).toMatchObject({ status: 'fetched' });
    expect(cloud.fetchUltracacheConfigurations).toHaveBeenCalledTimes(2);
  });

  it('reuses the newest stored set when the client cannot name the pipeline', async () => {
    for (const pipelineId of [undefined, null]) {
      cloud.readUltracachePipelineId.mockResolvedValue(pipelineId);
      const set = version(5);
      store.get.mockReturnValue(set);
      expect(await load()).toEqual({ status: 'cached', configurations: set });
    }
    expect(cloud.fetchUltracacheConfigurations).not.toHaveBeenCalled();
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
