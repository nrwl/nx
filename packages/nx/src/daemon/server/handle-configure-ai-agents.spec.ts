import {
  handleGetConfigureAiAgentsStatus,
  handleResetConfigureAiAgentsStatus,
} from './handle-configure-ai-agents';
import { getLatestNxTmpPath } from './latest-nx';
import { TempFs } from '../../internal-testing-utils/temp-fs';

vi.mock('../logger', () => ({ serverLogger: { log: vi.fn() } }));
vi.mock('./latest-nx', () => ({ getLatestNxTmpPath: vi.fn() }));

vi.mock('../../ai/utils', () => ({
  supportedAgents: ['claude'],
  getAgentConfigurations: vi.fn().mockResolvedValue({
    fullyConfiguredAgents: [
      { name: 'claude', displayName: 'Claude Code', outdated: false },
    ],
    partiallyConfiguredAgents: [],
    nonConfiguredAgents: [],
  }),
}));

describe('handleGetConfigureAiAgentsStatus', () => {
  beforeEach(async () => {
    process.env.NX_USE_LOCAL = 'true';
    await handleResetConfigureAiAgentsStatus();
  });

  afterEach(() => {
    delete process.env.NX_USE_LOCAL;
  });

  it('returns the agent statuses once they are computed', async () => {
    await handleGetConfigureAiAgentsStatus();

    await vi.waitFor(async () => {
      const { response } = await handleGetConfigureAiAgentsStatus();
      expect(response).toEqual({
        fullyConfiguredAgents: [{ name: 'claude', displayName: 'Claude Code' }],
        outdatedAgents: [],
        partiallyConfiguredAgents: [],
        nonConfiguredAgents: [],
      });
    });
  });

  it('reads agent status from the downloaded Nx installation', async () => {
    delete process.env.NX_USE_LOCAL;
    const install = new TempFs('nx-downloaded-agent-status-', false);
    vi.mocked(getLatestNxTmpPath).mockResolvedValue(install.tempDir);

    try {
      await install.createFiles({
        'node_modules/nx/package.json': JSON.stringify({
          name: 'nx',
          exports: { './src/*.js': './dist/src/*.js' },
        }),
        'node_modules/nx/dist/src/ai/utils.js': `
          exports.supportedAgents = ['claude'];
          exports.getAgentConfigurations = async () => ({
            fullyConfiguredAgents: [{ name: 'claude', displayName: 'Downloaded Nx' }],
            partiallyConfiguredAgents: [],
            nonConfiguredAgents: [],
          });
        `,
      });
      await handleGetConfigureAiAgentsStatus();

      await vi.waitFor(async () => {
        const { response } = await handleGetConfigureAiAgentsStatus();
        expect(response.fullyConfiguredAgents).toEqual([
          { name: 'claude', displayName: 'Downloaded Nx' },
        ]);
      });
    } finally {
      vi.mocked(getLatestNxTmpPath).mockReset();
      install.cleanup();
    }
  });
});
