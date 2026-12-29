import type { Tree } from '../../../generators/tree';
import { readJson } from '../../../generators/utils/json';
import { createTreeWithEmptyWorkspace } from '../../../generators/testing-utils/create-tree-with-empty-workspace';
import { HttpError } from '../../../utils/http-client';
import { connectToNxCloud } from './connect-to-nx-cloud';

const mocks = vi.hoisted(() => ({
  httpRequest: vi.fn(),
  verifyOrUpdateNxCloudClient: vi.fn(),
}));

vi.mock('../../../utils/http-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../utils/http-client')>()),
  httpRequest: mocks.httpRequest,
}));
vi.mock('../../update-manager', () => ({
  verifyOrUpdateNxCloudClient: mocks.verifyOrUpdateNxCloudClient,
}));
vi.mock('../../utilities/get-cloud-options', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('../../utilities/get-cloud-options')
  >()),
  getCloudOptions: () => ({ customProxyConfigPath: 'proxy.json' }),
}));
vi.mock('../../resolution-helpers', () => ({
  findAncestorNodeModules: () => [],
}));
vi.mock('../../../utils/git-utils', () => ({
  getVcsRemoteInfo: async () => null,
}));
vi.mock('../../../generators/internal-utils/format-changed-files', () => ({
  formatChangedFiles: async () => undefined,
}));

const httpError = (status: number) =>
  new HttpError({ status, headers: {}, data: {} });

function withClient(client: object) {
  mocks.verifyOrUpdateNxCloudClient.mockResolvedValue({
    version: '1',
    nxCloudClient: { configureLightClientRequire: () => () => {}, ...client },
  });
}

describe('connectToNxCloud', () => {
  let tree: Tree;
  const env = {
    NX_CLOUD_API: process.env.NX_CLOUD_API,
    NRWL_API: process.env.NRWL_API,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    tree = createTreeWithEmptyWorkspace();
    process.env.NX_CLOUD_API = 'https://eu.nx.app';
    delete process.env.NRWL_API;
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('creates the workspace anonymously without loading the Nx Cloud client', async () => {
    mocks.httpRequest.mockResolvedValue({
      data: { nxCloudId: 'anonymous-id', url: 'u' },
    });

    expect(await connectToNxCloud(tree, {})).toBe('anonymous-id');
    expect(readJson(tree, 'nx.json').nxCloudId).toBe('anonymous-id');
    expect(mocks.verifyOrUpdateNxCloudClient).not.toHaveBeenCalled();
  });

  it('falls back to v1 on a 404', async () => {
    mocks.httpRequest
      .mockRejectedValueOnce(httpError(404))
      .mockResolvedValueOnce({ data: { token: 'v1-token', url: 'u' } });

    expect(await connectToNxCloud(tree, {})).toBe('v1-token');
    expect(mocks.httpRequest).toHaveBeenLastCalledWith(
      'https://eu.nx.app/nx-cloud/create-org-and-workspace',
      expect.anything()
    );
    expect(mocks.verifyOrUpdateNxCloudClient).not.toHaveBeenCalled();
  });

  it('creates the workspace with the stored login on a 401', async () => {
    mocks.httpRequest.mockRejectedValue(httpError(401));
    const createWorkspaceWithLogin = vi.fn().mockResolvedValue({
      status: 'created',
      nxCloudId: 'logged-in-id',
      url: 'u',
    });
    withClient({ createWorkspaceWithLogin });

    expect(
      await connectToNxCloud(tree, { installationSource: 'nx-connect' })
    ).toBe('logged-in-id');
    expect(readJson(tree, 'nx.json').nxCloudId).toBe('logged-in-id');
    expect(mocks.verifyOrUpdateNxCloudClient).toHaveBeenCalledWith(
      expect.objectContaining({
        url: 'https://eu.nx.app',
        customProxyConfigPath: 'proxy.json',
        forceRevalidate: false,
      })
    );
    expect(createWorkspaceWithLogin).toHaveBeenCalledWith(
      expect.objectContaining({
        nxCloudUrl: 'https://eu.nx.app',
        installationSource: 'nx-connect',
        customProxyConfigPath: 'proxy.json',
        workspaceName: 'my-workspace',
      })
    );
  });

  it('passes a NRWL_API url to the Nx Cloud client loader', async () => {
    delete process.env.NX_CLOUD_API;
    process.env.NRWL_API = 'https://staging.nx.app';
    mocks.httpRequest.mockRejectedValue(httpError(401));
    withClient({
      createWorkspaceWithLogin: vi.fn().mockResolvedValue({
        status: 'created',
        nxCloudId: 'id',
        url: 'u',
      }),
    });

    await connectToNxCloud(tree, {});

    expect(mocks.verifyOrUpdateNxCloudClient).toHaveBeenCalledWith(
      expect.objectContaining({ url: 'https://staging.nx.app' })
    );
  });

  it('asks for a login when none is stored, leaving nx.json alone', async () => {
    mocks.httpRequest.mockRejectedValue(httpError(401));
    withClient({
      createWorkspaceWithLogin: vi.fn().mockResolvedValue({
        status: 'login-required',
        nxCloudUrl: 'https://login.eu.nx.app',
      }),
    });
    const nxJsonBefore = tree.read('nx.json', 'utf-8');

    const error = await connectToNxCloud(tree, { generateToken: true }).catch(
      (e) => e
    );

    expect(error.code).toBe('NX_CLOUD_LOGIN_REQUIRED');
    expect(error.nxCloudUrl).toBe('https://login.eu.nx.app');
    expect(error.bodyLines).toContain(
      '  npx nx@latest login https://login.eu.nx.app'
    );
    expect(error.bodyLines).toContain(
      '  NX_CLOUD_API=https://eu.nx.app npx nx@latest connect --generate-token'
    );
    expect(tree.read('nx.json', 'utf-8')).toBe(nxJsonBefore);
  });

  it('revalidates the Nx Cloud client once when it lacks the export', async () => {
    mocks.httpRequest.mockRejectedValue(httpError(401));
    withClient({});

    const error = await connectToNxCloud(tree, {}).catch((e) => e);

    expect(mocks.verifyOrUpdateNxCloudClient).toHaveBeenCalledTimes(2);
    expect(mocks.verifyOrUpdateNxCloudClient).toHaveBeenLastCalledWith(
      expect.objectContaining({ forceRevalidate: true })
    );
    expect(error.code).toBe('NX_CLOUD_CLIENT_UNAVAILABLE');
    expect(error.nxCloudUrl).toBe('https://eu.nx.app');
    expect(error.bodyLines).toContain(
      '  NX_CLOUD_API=https://eu.nx.app npx nx@latest connect'
    );
  });

  it('reports the Nx Cloud client as unavailable when it fails to load', async () => {
    mocks.httpRequest.mockRejectedValue(httpError(401));
    mocks.verifyOrUpdateNxCloudClient.mockRejectedValue(new Error('offline'));

    const error = await connectToNxCloud(tree, {}).catch((e) => e);

    expect(error.code).toBe('NX_CLOUD_CLIENT_UNAVAILABLE');
    expect(error.bodyLines).toContain('  offline');
    expect(mocks.verifyOrUpdateNxCloudClient).toHaveBeenCalledTimes(1);
  });

  it('asks for a new login when Nx Cloud rejects the stored one', async () => {
    mocks.httpRequest.mockRejectedValue(httpError(401));
    withClient({
      createWorkspaceWithLogin: vi.fn().mockRejectedValue(httpError(401)),
    });

    const error = await connectToNxCloud(tree, {}).catch((e) => e);

    expect(error.code).toBe('NX_CLOUD_LOGIN_REQUIRED');
    expect(error.bodyLines).toContain(
      '  npx nx@latest login https://eu.nx.app'
    );
  });

  it('reports the Nx Cloud client as unavailable when setting it up throws', async () => {
    mocks.httpRequest.mockRejectedValue(httpError(401));
    mocks.verifyOrUpdateNxCloudClient.mockResolvedValue({
      version: '1',
      nxCloudClient: {
        createWorkspaceWithLogin: vi.fn(),
        configureLightClientRequire: () => {
          throw new Error('broken bundle');
        },
      },
    });

    const error = await connectToNxCloud(tree, {}).catch((e) => e);

    expect(error.code).toBe('NX_CLOUD_CLIENT_UNAVAILABLE');
    expect(error.bodyLines).toContain('  broken bundle');
  });

  it('rethrows other failures of the logged-in request without retrying', async () => {
    mocks.httpRequest.mockRejectedValue(httpError(401));
    const failure = new Error('Request failed with status code 500');
    const createWorkspaceWithLogin = vi.fn().mockRejectedValue(failure);
    withClient({ createWorkspaceWithLogin });

    await expect(connectToNxCloud(tree, {})).rejects.toBe(failure);
    expect(createWorkspaceWithLogin).toHaveBeenCalledTimes(1);
  });

  it('rethrows other anonymous failures as before', async () => {
    mocks.httpRequest.mockRejectedValue(httpError(500));

    await expect(connectToNxCloud(tree, {})).rejects.toThrow(
      'Request failed with status code 500'
    );
    expect(mocks.verifyOrUpdateNxCloudClient).not.toHaveBeenCalled();
  });
});
