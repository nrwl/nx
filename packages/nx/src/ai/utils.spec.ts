import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { installAgentPluginsForUser } from './set-up-ai-agents/install-agent-plugins';
import { configureAgents, getAgentConfigurations } from './utils';

vi.mock('./set-up-ai-agents/install-agent-plugins', () => ({
  installAgentPluginsForUser: vi.fn(),
}));

describe('AI agent configuration detection', () => {
  let workspaceRoot: string;

  beforeEach(() => {
    workspaceRoot = mkdtempSync(join(tmpdir(), 'nx-ai-utils-'));
    vi.mocked(installAgentPluginsForUser).mockResolvedValue({
      messages: [],
      errors: [],
    });
    writeFileSync(join(workspaceRoot, 'nx.json'), '{}');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(workspaceRoot, { recursive: true, force: true });
  });

  it.each([
    ['an unquoted', '[mcp_servers.nx-mcp]'],
    ['a quoted', '[mcp_servers."nx-mcp"]'],
  ])(
    'detects Codex MCP config written with %s server name',
    async (_, header) => {
      mkdirSync(join(workspaceRoot, '.codex'), { recursive: true });
      writeFileSync(
        join(workspaceRoot, '.codex', 'config.toml'),
        `${header}
command = "npx"
args = ["nx", "mcp"]
`
      );

      const configurations = await getAgentConfigurations(
        ['codex'],
        workspaceRoot
      );

      expect(configurations.nonConfiguredAgents).toEqual([]);
      expect(configurations.fullyConfiguredAgents).toMatchObject([
        { name: 'codex' },
      ]);
    }
  );

  it('does not detect Codex MCP config when the nx-mcp table is commented out', async () => {
    mkdirSync(join(workspaceRoot, '.codex'), { recursive: true });
    writeFileSync(
      join(workspaceRoot, '.codex', 'config.toml'),
      `[mcp_servers.other]
command = "other-mcp"

# [mcp_servers."nx-mcp"]
# command = "npx"
# args = ["nx", "mcp"]
`
    );

    const configurations = await getAgentConfigurations(
      ['codex'],
      workspaceRoot
    );

    expect(configurations.fullyConfiguredAgents).toEqual([]);
    expect(configurations.nonConfiguredAgents).toMatchObject([
      { name: 'codex' },
    ]);
  });

  it('counts Claude Code with only the legacy plugin as configured and outdated', async () => {
    mkdirSync(join(workspaceRoot, '.claude'), { recursive: true });
    writeFileSync(
      join(workspaceRoot, '.claude', 'settings.json'),
      JSON.stringify({ enabledPlugins: { 'nx@nx-claude-plugins': true } })
    );

    const configurations = await getAgentConfigurations(
      ['claude'],
      workspaceRoot
    );

    expect(configurations.fullyConfiguredAgents).toMatchObject([
      { name: 'claude', outdated: true },
    ]);
  });

  it.each(['claude', 'codex', 'opencode'] as const)(
    'counts %s as up to date after configuring it',
    async (agent) => {
      await configureAgents([agent], workspaceRoot);

      const configurations = await getAgentConfigurations(
        [agent],
        workspaceRoot
      );

      expect(configurations.fullyConfiguredAgents).toMatchObject([
        { name: agent, outdated: false },
      ]);
    }
  );

  it('counts an agent without the plugin installed for the user as outdated', async () => {
    await configureAgents(['claude'], workspaceRoot);
    vi.mocked(installAgentPluginsForUser).mockResolvedValue({
      messages: [{ title: 'nx@nx-plugins not installed for Claude Code' }],
      errors: [],
    });

    const configurations = await getAgentConfigurations(
      ['claude'],
      workspaceRoot
    );

    expect(installAgentPluginsForUser).toHaveBeenLastCalledWith(
      'claude',
      ['nx@nx-plugins'],
      { check: true }
    );
    expect(configurations.fullyConfiguredAgents).toMatchObject([
      { name: 'claude', outdated: true },
    ]);
  });

  it('detects a Codex config that only enables the nx plugin', async () => {
    mkdirSync(join(workspaceRoot, '.codex'), { recursive: true });
    writeFileSync(
      join(workspaceRoot, '.codex', 'config.toml'),
      '[plugins."nx@nx-plugins"]\nenabled = true\n'
    );

    const configurations = await getAgentConfigurations(
      ['codex'],
      workspaceRoot
    );

    expect(configurations.fullyConfiguredAgents).toMatchObject([
      { name: 'codex', outdated: true },
    ]);
  });

  it('counts OpenCode with only the nx-mcp server Nx wrote as configured and outdated', async () => {
    writeFileSync(
      join(workspaceRoot, 'opencode.json'),
      JSON.stringify({
        mcp: {
          'nx-mcp': {
            type: 'local',
            command: ['npx', 'nx', 'mcp'],
            enabled: true,
          },
        },
      })
    );

    const configurations = await getAgentConfigurations(
      ['opencode'],
      workspaceRoot
    );

    expect(configurations.fullyConfiguredAgents).toMatchObject([
      { name: 'opencode', outdated: true },
    ]);
  });

  it('detects the nx plugin in an OpenCode JSONC config', async () => {
    mkdirSync(join(workspaceRoot, '.opencode'), { recursive: true });
    writeFileSync(
      join(workspaceRoot, '.opencode', 'opencode.jsonc'),
      `{
  // Nx
  "plugins": ["github:nrwl/nx-ai-agents-config#main::path:plugins/nx"],
}
`
    );

    const configurations = await getAgentConfigurations(
      ['opencode'],
      workspaceRoot
    );

    expect(configurations.fullyConfiguredAgents).toMatchObject([
      {
        name: 'opencode',
        configPath: join(workspaceRoot, '.opencode', 'opencode.jsonc'),
      },
    ]);
  });

  it('does not count OpenCode as configured without an Nx entry', async () => {
    writeFileSync(
      join(workspaceRoot, 'opencode.json'),
      JSON.stringify({ model: 'anthropic/claude-sonnet-5-5' })
    );

    const configurations = await getAgentConfigurations(
      ['opencode'],
      workspaceRoot
    );

    expect(configurations.nonConfiguredAgents).toMatchObject([
      { name: 'opencode' },
    ]);
  });
});
