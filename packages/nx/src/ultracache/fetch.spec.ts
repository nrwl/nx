import type { NxCloudClient } from '../nx-cloud/update-manager';
import {
  fetchUltracacheConfigurations,
  ultracacheConfigurationReuse,
} from './fetch';

const cloud = vi.hoisted(() => ({
  verifyOrUpdateNxCloudClient: vi.fn(),
  readUltracacheConfigurations: vi.fn(),
}));

vi.mock('../nx-cloud/update-manager', () => ({
  verifyOrUpdateNxCloudClient: cloud.verifyOrUpdateNxCloudClient,
}));
vi.mock('../utils/logger', () => ({ logger: { verbose: vi.fn() } }));
vi.mock('../nx-cloud/resolution-helpers', () => ({
  findAncestorNodeModules: () => [],
}));

describe('fetchUltracacheConfigurations', () => {
  const withClient = (client: object) =>
    cloud.verifyOrUpdateNxCloudClient.mockResolvedValue({
      nxCloudClient: { configureLightClientRequire: () => () => {}, ...client },
    });

  beforeEach(() => {
    vi.clearAllMocks();
    withClient({
      readUltracacheConfigurations: cloud.readUltracacheConfigurations,
    });
  });

  it('reads with the run options and returns what Nx Cloud sent', async () => {
    const result = { configurations: {} };
    cloud.readUltracacheConfigurations.mockResolvedValue(result);
    expect(await fetchUltracacheConfigurations({ accessToken: 't' })).toBe(
      result
    );
    expect(cloud.readUltracacheConfigurations).toHaveBeenCalledWith(
      expect.objectContaining({ nxCloudOptions: { accessToken: 't' } })
    );
  });

  it('prefers immutable files and preserves errors and empty results from that hook', async () => {
    const files = {
      commits: ['head'],
      updatedAt: 42,
      manifestPath: '/m',
      filesDirectory: '/f',
    };
    const readFiles = vi
      .fn()
      .mockResolvedValueOnce(files)
      .mockResolvedValueOnce(null);
    withClient({
      readUltracacheConfigurationFiles: readFiles,
      readUltracacheConfigurations: cloud.readUltracacheConfigurations,
    });
    await expect(
      fetchUltracacheConfigurations({ accessToken: 't' })
    ).resolves.toEqual({ files });
    expect(readFiles).toHaveBeenCalledWith({
      nxCloudOptions: { accessToken: 't' },
      workspaceRoot: expect.any(String),
      timeoutMs: 10_000,
    });
    await expect(fetchUltracacheConfigurations({})).rejects.toMatchObject({
      code: 'NO_CONFIGURATIONS',
    });
    const error = Object.assign(new Error('corrupt'), {
      code: 'INVALID_RESPONSE',
    });
    readFiles.mockRejectedValueOnce(error);
    await expect(fetchUltracacheConfigurations({})).rejects.toBe(error);
    expect(cloud.readUltracacheConfigurations).not.toHaveBeenCalled();
  });

  it('passes the client error through with its code', async () => {
    const offline = Object.assign(new Error('getaddrinfo'), {
      code: 'ENOTFOUND',
    });
    cloud.readUltracacheConfigurations.mockRejectedValue(offline);
    await expect(fetchUltracacheConfigurations({})).rejects.toBe(offline);
  });

  it.each([
    [
      'no set',
      () => cloud.readUltracacheConfigurations.mockResolvedValue(null),
      'NO_CONFIGURATIONS',
    ],
    [
      'a client that predates Ultracache',
      () => withClient({}),
      'UNSUPPORTED_CLIENT',
    ],
    [
      'no client',
      () => cloud.verifyOrUpdateNxCloudClient.mockResolvedValue(null),
      'NO_CLOUD_CLIENT',
    ],
    [
      'a client that fails to load',
      () =>
        cloud.verifyOrUpdateNxCloudClient.mockRejectedValue(
          new Error('ENOSPC')
        ),
      'NO_CLOUD_CLIENT',
    ],
  ])('throws a coded error for %s', async (_, arrange, code) => {
    arrange();
    await expect(fetchUltracacheConfigurations({})).rejects.toMatchObject({
      code,
    });
  });
});

describe('ultracacheConfigurationReuse', () => {
  const client = (value: object) => Promise.resolve(value as NxCloudClient);

  it("asks the client about the commit with the run's options", async () => {
    const toReuse = vi.fn(() => 7);
    const record = vi.fn();
    const reuse = await ultracacheConfigurationReuse(
      client({
        ultracacheConfigurationsToReuse: toReuse,
        recordUltracacheConfigurationsImport: record,
      }),
      'head',
      { accessToken: 't' }
    );

    expect(reuse.toReuse()).toBe(7);
    reuse.recordImport(8);
    expect(toReuse).toHaveBeenCalledWith({
      commit: 'head',
      nxCloudOptions: { accessToken: 't' },
    });
    expect(record).toHaveBeenCalledWith({
      commit: 'head',
      fetchedAt: 8,
      nxCloudOptions: { accessToken: 't' },
    });
  });

  it('reuses the newest stored set with an older client', async () => {
    const reuse = await ultracacheConfigurationReuse(client({}), 'head', {});
    expect(reuse.toReuse()).toBeUndefined();
    expect(() => reuse.recordImport(1)).not.toThrow();
  });

  it('reuses no stored set without a client', async () => {
    for (const cloudClient of [
      Promise.resolve(undefined),
      Promise.reject(new Error('ENOSPC')),
    ]) {
      const reuse = await ultracacheConfigurationReuse(cloudClient, 'head', {});
      expect(reuse.toReuse()).toBeNull();
    }
  });

  it('fetches when the client fails to answer, and survives a failed record', async () => {
    const fail = () => {
      throw new Error('EACCES');
    };
    const reuse = await ultracacheConfigurationReuse(
      client({
        ultracacheConfigurationsToReuse: fail,
        recordUltracacheConfigurationsImport: fail,
      }),
      'head',
      {}
    );

    expect(reuse.toReuse()).toBeNull();
    expect(() => reuse.recordImport(1)).not.toThrow();
  });
});
