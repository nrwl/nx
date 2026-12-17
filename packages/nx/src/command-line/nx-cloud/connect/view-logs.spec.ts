import { createNxCloudLoginRequiredError } from '../../../nx-cloud/utilities/nx-cloud-login-error';
import { output } from '../../../utils/output';
import {
  connectExistingRepoToNxCloudPrompt,
  connectWorkspaceToCloud,
} from './connect-to-nx-cloud';
import { viewLogs } from './view-logs';

vi.mock('../../../config/nx-json', () => ({ readNxJson: () => ({}) }));
vi.mock('./connect-to-nx-cloud', () => ({
  connectExistingRepoToNxCloudPrompt: vi.fn(),
  connectWorkspaceToCloud: vi.fn(),
}));

describe('viewLogs', () => {
  const env = process.env.NX_CLOUD_API;

  beforeEach(() => {
    vi.mocked(connectExistingRepoToNxCloudPrompt).mockResolvedValue('yes');
    vi.spyOn(output, 'log').mockImplementation(() => {});
    process.env.NX_CLOUD_API = 'https://eu.nx.app';
    vi.stubEnv('NX_CLOUD_ACCESS_TOKEN', '');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    if (env === undefined) delete process.env.NX_CLOUD_API;
    else process.env.NX_CLOUD_API = env;
  });

  it('asks to log in and run view-logs again, not to connect, when login is required', async () => {
    vi.mocked(connectWorkspaceToCloud).mockRejectedValue(
      createNxCloudLoginRequiredError(
        'https://eu.nx.app',
        'NX_CLOUD_API=https://eu.nx.app npx nx@latest connect --generate-token'
      )
    );
    const error = vi.spyOn(output, 'error').mockImplementation(() => {});

    expect(await viewLogs()).toBe(1);

    const { bodyLines } = error.mock.calls[0][0];
    expect(bodyLines).toContain('  npx nx@latest login https://eu.nx.app');
    expect(bodyLines).toContain(
      '  NX_CLOUD_API=https://eu.nx.app npx nx view-logs'
    );
    expect(bodyLines.join('\n')).not.toContain('nx@latest connect');
  });
});
