import {
  CliResult,
  installAgentPluginsForUser,
  InstallContext,
  PluginCliAgent,
} from './install-agent-plugins';

const ok = (stdout: unknown): CliResult => ({
  code: 0,
  stdout: JSON.stringify(stdout),
  stderr: '',
});

/** A fake agent CLI that answers from a table of `args` -> result. */
function fakeCli(answers: Record<string, CliResult | undefined>) {
  const calls: string[] = [];
  const runCli = vi.fn(async (agent: PluginCliAgent, args: string[]) => {
    const command = `${agent} ${args.join(' ')}`;
    calls.push(command);
    return command in answers
      ? answers[command]
      : { code: 0, stdout: '', stderr: '' };
  });
  return { runCli, calls };
}

const context = (
  runCli: InstallContext['runCli'],
  check = false
): InstallContext => ({
  check,
  runCli,
  isCI: () => false,
  isAgentShell: () => false,
});

const CLAUDE_MARKETPLACE_URL =
  'https://raw.githubusercontent.com/nrwl/nx-ai-agents-config/main/plugins/.claude-plugin/marketplace.json';

describe('installAgentPluginsForUser', () => {
  describe('claude', () => {
    it('adds the marketplace by URL and installs the missing plugins at user scope', async () => {
      const { runCli, calls } = fakeCli({
        'claude plugin list --json': ok([
          { id: 'nx@nx-plugins', scope: 'project', enabled: true },
        ]),
        'claude plugin marketplace list --json': ok([]),
      });

      const results = await installAgentPluginsForUser(
        'claude',
        ['nx@nx-plugins', 'nx-cloud@nx-plugins'],
        context(runCli)
      );

      expect(calls).toEqual([
        'claude plugin list --json',
        'claude plugin marketplace list --json',
        `claude plugin marketplace add ${CLAUDE_MARKETPLACE_URL}`,
        'claude plugin install nx@nx-plugins --scope user',
        'claude plugin install nx-cloud@nx-plugins --scope user',
      ]);
      expect(results).toEqual({
        messages: [
          {
            title:
              'Installed nx@nx-plugins and nx-cloud@nx-plugins for Claude Code for your user',
          },
        ],
        errors: [],
      });
    });

    it('does not add a marketplace the user already has', async () => {
      const { runCli, calls } = fakeCli({
        'claude plugin list --json': ok([]),
        'claude plugin marketplace list --json': ok([{ name: 'nx-plugins' }]),
      });

      await installAgentPluginsForUser(
        'claude',
        ['nx@nx-plugins'],
        context(runCli)
      );

      expect(calls).toEqual([
        'claude plugin list --json',
        'claude plugin marketplace list --json',
        'claude plugin install nx@nx-plugins --scope user',
      ]);
    });

    it('does nothing when the plugins are installed for the user', async () => {
      const { runCli, calls } = fakeCli({
        'claude plugin list --json': ok([
          { id: 'nx@nx-plugins', scope: 'user', enabled: true },
        ]),
      });

      const results = await installAgentPluginsForUser(
        'claude',
        ['nx@nx-plugins'],
        context(runCli)
      );

      expect(calls).toEqual(['claude plugin list --json']);
      expect(results).toEqual({ messages: [], errors: [] });
    });
  });

  describe('codex', () => {
    it('adds the marketplace by repository and adds the missing plugins', async () => {
      const { runCli, calls } = fakeCli({
        'codex plugin list --json': ok({
          installed: [{ pluginId: 'nx@nx-plugins', enabled: false }],
        }),
        'codex plugin marketplace list --json': ok({ marketplaces: [] }),
      });

      await installAgentPluginsForUser(
        'codex',
        ['nx@nx-plugins'],
        context(runCli)
      );

      expect(calls).toEqual([
        'codex plugin list --json',
        'codex plugin marketplace list --json',
        'codex plugin marketplace add nrwl/nx-ai-agents-config',
        'codex plugin add nx@nx-plugins',
      ]);
    });
  });

  it('only reports a missing plugin in check mode', async () => {
    const { runCli, calls } = fakeCli({
      'claude plugin list --json': ok([]),
    });

    const results = await installAgentPluginsForUser(
      'claude',
      ['nx@nx-plugins'],
      context(runCli, true)
    );

    expect(calls).toEqual(['claude plugin list --json']);
    expect(results.messages).toEqual([
      expect.objectContaining({
        title: 'nx@nx-plugins not installed for Claude Code',
      }),
    ]);
  });

  it('does nothing in CI', async () => {
    const { runCli } = fakeCli({});

    const results = await installAgentPluginsForUser(
      'claude',
      ['nx@nx-plugins'],
      {
        ...context(runCli),
        isCI: () => true,
      }
    );

    expect(runCli).not.toHaveBeenCalled();
    expect(results).toEqual({ messages: [], errors: [] });
  });

  it('does nothing when the agent is not on the PATH', async () => {
    const { runCli } = fakeCli({ 'claude plugin list --json': undefined });

    const results = await installAgentPluginsForUser(
      'claude',
      ['nx@nx-plugins'],
      context(runCli)
    );

    expect(results).toEqual({ messages: [], errors: [] });
  });

  it('reports a failing step as an error instead of throwing', async () => {
    const { runCli } = fakeCli({
      'claude plugin list --json': ok([]),
      'claude plugin marketplace list --json': ok([{ name: 'nx-plugins' }]),
      'claude plugin install nx@nx-plugins --scope user': {
        code: 1,
        stdout: '',
        stderr: 'network down\n',
      },
    });

    const results = await installAgentPluginsForUser(
      'claude',
      ['nx@nx-plugins'],
      context(runCli)
    );

    expect(results.messages).toEqual([]);
    expect(results.errors).toEqual([
      {
        title:
          'Failed to install the Nx plugins for Claude Code. Please install them manually.',
        bodyLines: [
          '`claude plugin install nx@nx-plugins --scope user` exited with 1: network down',
          'Run:',
          `  claude plugin marketplace add ${CLAUDE_MARKETPLACE_URL}`,
          '  claude plugin install nx@nx-plugins --scope user',
        ],
      },
    ]);
  });

  it('says to run the commands from a regular terminal inside an agent', async () => {
    const { runCli } = fakeCli({
      'codex plugin list --json': ok({ installed: [] }),
      'codex plugin marketplace list --json': ok({ marketplaces: [] }),
      'codex plugin marketplace add nrwl/nx-ai-agents-config': {
        code: 1,
        stdout: '',
        stderr: 'EPERM: operation not permitted',
      },
    });

    const results = await installAgentPluginsForUser(
      'codex',
      ['nx@nx-plugins'],
      {
        ...context(runCli),
        isAgentShell: () => true,
      }
    );

    expect(results.errors[0].bodyLines).toEqual([
      '`codex plugin marketplace add nrwl/nx-ai-agents-config` exited with 1: EPERM: operation not permitted',
      'Run these from a regular terminal, outside OpenAI Codex or any other agent:',
      '  codex plugin marketplace add nrwl/nx-ai-agents-config',
      '  codex plugin add nx@nx-plugins',
    ]);
  });

  it('reports a CLI too old to list plugins as JSON', async () => {
    const { runCli } = fakeCli({
      'claude plugin list --json': { code: 0, stdout: 'nope', stderr: '' },
    });

    const results = await installAgentPluginsForUser(
      'claude',
      ['nx@nx-plugins'],
      context(runCli)
    );

    expect(results.errors[0].bodyLines[0]).toContain('too old');
  });
});
