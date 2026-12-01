import { createTreeWithEmptyWorkspace } from '../../generators/testing-utils/create-tree-with-empty-workspace';
import { Tree } from '../../generators/tree';
import { readJson, updateJson } from '../../generators/utils/json';
import * as cloneModule from '../../ai/clone-ai-config-repo';
import * as installedNxVersionUtils from '../../utils/installed-nx-version';
import update from './update-ai-agents-to-plugins';

describe('update-ai-agents-to-plugins migration', () => {
  let tree: Tree;

  beforeEach(() => {
    tree = createTreeWithEmptyWorkspace();
    vi.spyOn(installedNxVersionUtils, 'getInstalledNxVersion').mockReturnValue(
      '24.2.0'
    );
    vi.spyOn(cloneModule, 'getAiConfigRepoPath').mockImplementation(() => {
      throw new Error('no network in tests');
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('should switch a legacy Claude Code setup to the nx plugin', async () => {
    tree.write(
      '.claude/settings.json',
      JSON.stringify({
        extraKnownMarketplaces: {
          'nx-claude-plugins': {
            source: { source: 'github', repo: 'nrwl/nx-ai-agents-config' },
          },
        },
        enabledPlugins: { 'nx@nx-claude-plugins': true },
      })
    );

    const result = await update(tree);

    const settings = readJson(tree, '.claude/settings.json');
    expect(settings.extraKnownMarketplaces).toEqual({
      'nx-plugins': {
        source: {
          source: 'github',
          repo: 'nrwl/nx-ai-agents-config',
          path: 'plugins/.claude-plugin/marketplace.json',
        },
      },
    });
    expect(settings.enabledPlugins).toEqual({
      'nx@nx-claude-plugins': false,
      'nx@nx-plugins': true,
    });
    expect(result.nextSteps).toEqual([
      expect.stringContaining('nx configure-ai-agents'),
    ]);
    expect(result.skipAgentic).toBe(true);
  });

  it('should enable the plugins in a legacy Codex setup', async () => {
    updateJson(tree, 'nx.json', (json) => ({ ...json, nxCloudId: 'abc' }));
    tree.write(
      '.codex/config.toml',
      `[mcp_servers.nx-mcp]
command = "npx"
args = ["nx", "mcp"]
`
    );

    await update(tree);

    const toml = tree.read('.codex/config.toml', 'utf-8');
    expect(toml).toContain('[plugins."nx@nx-plugins"]\nenabled = true');
    expect(toml).toContain('[plugins."nx-cloud@nx-plugins"]\nenabled = true');
    expect(tree.exists('.claude/settings.json')).toBe(false);
  });

  it('should not set up agents the workspace does not use', async () => {
    tree.write('opencode.json', JSON.stringify({ mcp: {} }));
    tree.write('.gemini/settings.json', '{"mcpServers":{"nx-mcp":{}}}');
    const before = tree.listChanges().map((c) => c.path);

    const result = await update(tree);

    expect(tree.listChanges().map((c) => c.path)).toEqual(before);
    expect(result).toEqual({ skipAgentic: true });
  });

  it('should be idempotent', async () => {
    tree.write(
      '.claude/settings.json',
      JSON.stringify({ enabledPlugins: { 'nx@nx-claude-plugins': true } })
    );
    tree.write('.codex/config.toml', '[mcp_servers.nx-mcp]\ncommand = "npx"\n');

    await update(tree);
    const claude = tree.read('.claude/settings.json', 'utf-8');
    const codex = tree.read('.codex/config.toml', 'utf-8');
    await update(tree);

    expect(tree.read('.claude/settings.json', 'utf-8')).toEqual(claude);
    expect(tree.read('.codex/config.toml', 'utf-8')).toEqual(codex);
  });

  it('should skip an unparseable Claude settings file without throwing', async () => {
    tree.write('.claude/settings.json', '{ not json');

    const result = await update(tree);

    expect(tree.read('.claude/settings.json', 'utf-8')).toEqual('{ not json');
    expect(result).toEqual({ skipAgentic: true });
  });

  it('should not suggest a user install when only skills were updated', async () => {
    tree.write(
      'opencode.json',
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

    const result = await update(tree);

    expect(result).toEqual({ nextSteps: [], skipAgentic: true });
  });
});
