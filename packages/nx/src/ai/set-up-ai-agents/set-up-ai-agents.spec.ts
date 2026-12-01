import type { MockInstance } from 'vitest';
import { createTreeWithEmptyWorkspace } from '../../generators/testing-utils/create-tree-with-empty-workspace';
import { Tree } from '../../generators/tree';

import { setupAiAgentsGenerator } from './set-up-ai-agents';
import { SetupAiAgentsGeneratorSchema } from './schema';
import { readJson, updateJson } from '../../generators/utils/json';
import { NX_ALLOWLIST_ROOTS } from '../constants';
import * as installedNxVersionUtils from '../../utils/installed-nx-version';
import * as cloneModule from '../clone-ai-config-repo';
import { logger } from '../../utils/logger';
import { DirectoryRefusedError } from '../../utils/owned-private-dir';
import * as provenance from '../../utils/provenance';
import * as packageJsonUtils from '../../utils/package-json';
import * as fs from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { installAgentPluginsForUser } from './install-agent-plugins';

vi.mock('./install-agent-plugins', () => ({
  installAgentPluginsForUser: vi
    .fn()
    .mockResolvedValue({ messages: [], errors: [] }),
}));

vi.mock('fs', async () => {
  const actual = await vi.importActual('fs');
  return {
    ...actual,
    existsSync: vi
      .fn()
      .mockImplementation((...args: any[]) => actual.existsSync(...args)),
    readFileSync: vi
      .fn()
      .mockImplementation((...args: any[]) => actual.readFileSync(...args)),
  };
});

function setAnalytics(tree: Tree, analytics: boolean) {
  updateJson(tree, 'nx.json', (json) => ({ ...json, analytics }));
}

function connectToNxCloud(tree: Tree) {
  updateJson(tree, 'nx.json', (json) => ({ ...json, nxCloudId: 'abc123' }));
}

describe('setup-ai-agents generator', () => {
  let tree: Tree;
  let getInstalledNxVersionSpy: MockInstance;

  beforeEach(() => {
    // No formatter: these assertions compare against the exact string the
    // generator builds, so any formatting in the loop breaks them.
    tree = createTreeWithEmptyWorkspace({ formatter: 'none' });
    // Use local implementation instead of fetching from latest
    process.env.NX_AI_FILES_USE_LOCAL = 'true';

    // Mock getInstalledNxVersion to return Nx 22+ by default
    // This ensures existing tests pass by defaulting to the new format
    getInstalledNxVersionSpy = vi
      .spyOn(installedNxVersionUtils, 'getInstalledNxVersion')
      .mockReturnValue('22.0.0');
  });

  afterEach(() => {
    delete process.env.NX_AI_FILES_USE_LOCAL;
    if (getInstalledNxVersionSpy) {
      getInstalledNxVersionSpy.mockRestore();
    }
  });

  it('should use specified directory', async () => {
    const options: SetupAiAgentsGeneratorSchema = {
      directory: 'custom-dir',
    };

    await setupAiAgentsGenerator(tree, options);

    expect(tree.exists('custom-dir/.claude/settings.json')).toBe(true);
    expect(tree.exists('custom-dir/.codex/config.toml')).toBe(true);
  });

  it('installs the exact version whose provenance was verified', async () => {
    delete process.env.NX_AI_FILES_USE_LOCAL;
    const provenanceSpy = vi
      .spyOn(provenance, 'resolveVersionWithProvenance')
      .mockResolvedValue('1.0.0');
    const installSpy = vi
      .spyOn(packageJsonUtils, 'installPackageToTmp')
      .mockImplementation(() => {
        throw new Error('stub: no install in tests');
      });

    try {
      await setupAiAgentsGenerator(tree, { directory: '.' });

      expect(provenanceSpy).toHaveBeenCalledWith('nx', 'latest', tree.root);
      expect(installSpy).toHaveBeenCalledWith('nx', '1.0.0', expect.anything());
    } finally {
      provenanceSpy.mockRestore();
      installSpy.mockRestore();
    }
  });

  describe('rules files', () => {
    const rulesFiles = ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md'];

    it('should not create rules files', async () => {
      await setupAiAgentsGenerator(tree, { directory: '.' });

      for (const file of rulesFiles) {
        expect(tree.exists(file)).toBe(false);
      }
    });

    it('should leave rules files without an Nx block untouched', async () => {
      const existing = '# My Project\n\nSome content\n';
      for (const file of rulesFiles) {
        tree.write(file, existing);
      }

      await setupAiAgentsGenerator(tree, { directory: '.' });

      for (const file of rulesFiles) {
        expect(tree.read(file, 'utf-8')).toEqual(existing);
      }
    });

    it('should remove the Nx block older versions wrote', async () => {
      const nxBlock =
        '<!-- nx configuration start-->\nOutdated\n<!-- nx configuration end-->';
      tree.write('custom-dir/AGENTS.md', `# My Project\n\n${nxBlock}\n`);
      tree.write('custom-dir/CLAUDE.md', `${nxBlock}\n`);

      await setupAiAgentsGenerator(tree, {
        directory: 'custom-dir',
        agents: ['claude'],
      });

      expect(tree.read('custom-dir/AGENTS.md', 'utf-8')).toEqual(
        '# My Project\n'
      );
      expect(tree.exists('custom-dir/CLAUDE.md')).toBe(false);
    });
  });

  describe('agent-specific file generation', () => {
    describe('claude', () => {
      it('should NOT generate claude files when claude is not in agents array', async () => {
        const options: SetupAiAgentsGeneratorSchema = {
          directory: '.',
          agents: ['codex'],
        };

        await setupAiAgentsGenerator(tree, options);

        expect(tree.exists('.claude/settings.json')).toBe(false);
      });

      it('should create .claude/settings.json with plugin configuration when file does not exist', async () => {
        const options: SetupAiAgentsGeneratorSchema = {
          directory: '.',
          agents: ['claude'],
        };

        await setupAiAgentsGenerator(tree, options);

        expect(tree.exists('.claude/settings.json')).toBe(true);
        const config = JSON.parse(
          tree.read('.claude/settings.json')?.toString() ?? '{}'
        );
        expect(config.extraKnownMarketplaces).toEqual({
          'nx-plugins': {
            source: {
              source: 'github',
              repo: 'nrwl/nx-ai-agents-config',
              path: 'plugins/.claude-plugin/marketplace.json',
            },
          },
        });
        expect(config.enabledPlugins).toEqual({ 'nx@nx-plugins': true });
      });

      it('should add plugin configuration to existing .claude/settings.json', async () => {
        const options: SetupAiAgentsGeneratorSchema = {
          directory: '.',
          agents: ['claude'],
        };

        // Create existing config
        tree.write(
          '.claude/settings.json',
          JSON.stringify({ someOtherConfig: 'value' }, null, 2)
        );

        await setupAiAgentsGenerator(tree, options);

        const config = JSON.parse(
          tree.read('.claude/settings.json')?.toString() ?? '{}'
        );
        expect(config.someOtherConfig).toBe('value');
        expect(config.extraKnownMarketplaces).toEqual({
          'nx-plugins': {
            source: {
              source: 'github',
              repo: 'nrwl/nx-ai-agents-config',
              path: 'plugins/.claude-plugin/marketplace.json',
            },
          },
        });
        expect(config.enabledPlugins).toEqual({ 'nx@nx-plugins': true });
      });

      it('should put every sandbox grant in the committed settings file', async () => {
        const options: SetupAiAgentsGeneratorSchema = {
          directory: '.',
          agents: ['claude'],
        };
        tree.write(
          '.claude/settings.json',
          JSON.stringify({
            sandbox: {
              filesystem: {
                allowRead: ['/existing/read'],
                allowWrite: ['/existing/write'],
              },
            },
          })
        );

        await setupAiAgentsGenerator(tree, options);

        const config = readJson(tree, '.claude/settings.json');

        // Every entry is machine-independent, so the committed file is enough
        // and no per-machine settings file is written. Worktree cache data
        // lives under ~/.nx, which the ~/.nx grant already covers.
        expect(tree.exists('.claude/settings.local.json')).toBe(false);
        expect(config.sandbox.filesystem.allowRead).toEqual([
          '/existing/read',
          '/tmp/.nx',
          '~/.nx',
        ]);
        expect(config.sandbox.filesystem.allowWrite).toEqual([
          '/existing/write',
          '/tmp/.nx',
          '~/.nx',
        ]);
        expect(config.sandbox.network.allowUnixSockets).toEqual([
          '/tmp/.nx',
          '~/.nx',
        ]);
        // The scoped entry covers binding, so no blanket grant is written.
        expect(config.sandbox.network.allowAllUnixSockets).toBeUndefined();
      });

      it('should allow analytics requests through the sandbox network filter when analytics are enabled', async () => {
        const options: SetupAiAgentsGeneratorSchema = {
          directory: '.',
          agents: ['claude'],
        };
        setAnalytics(tree, true);

        await setupAiAgentsGenerator(tree, options);

        const config = JSON.parse(
          tree.read('.claude/settings.json')?.toString() ?? '{}'
        );
        expect(config.sandbox.network.allowedDomains).toEqual([
          'www.google-analytics.com',
        ]);
      });

      it('should not allow analytics requests through the sandbox network filter when analytics are disabled', async () => {
        const options: SetupAiAgentsGeneratorSchema = {
          directory: '.',
          agents: ['claude'],
        };
        setAnalytics(tree, false);

        await setupAiAgentsGenerator(tree, options);

        const config = JSON.parse(
          tree.read('.claude/settings.json')?.toString() ?? '{}'
        );
        // The socket and filesystem grants are still written: Nx needs them
        // whether or not analytics are on. Only the egress follows the opt-in.
        expect(config.sandbox.network.allowedDomains).toBeUndefined();
        expect(config.sandbox.network.allowUnixSockets).toEqual(
          NX_ALLOWLIST_ROOTS
        );
      });

      it('should not allow analytics requests through the sandbox network filter when no analytics preference is set', async () => {
        const options: SetupAiAgentsGeneratorSchema = {
          directory: '.',
          agents: ['claude'],
        };

        await setupAiAgentsGenerator(tree, options);

        const config = JSON.parse(
          tree.read('.claude/settings.json')?.toString() ?? '{}'
        );
        // The socket and filesystem grants are still written: Nx needs them
        // whether or not analytics are on. Only the egress follows the opt-in.
        expect(config.sandbox.network.allowedDomains).toBeUndefined();
        expect(config.sandbox.network.allowUnixSockets).toEqual(
          NX_ALLOWLIST_ROOTS
        );
      });

      it('should leave an existing sandbox network filter untouched when analytics are disabled', async () => {
        const options: SetupAiAgentsGeneratorSchema = {
          directory: '.',
          agents: ['claude'],
        };
        setAnalytics(tree, false);

        tree.write(
          '.claude/settings.json',
          JSON.stringify({
            sandbox: {
              network: {
                allowedDomains: ['example.com'],
              },
            },
          })
        );

        await setupAiAgentsGenerator(tree, options);

        const config = JSON.parse(
          tree.read('.claude/settings.json')?.toString() ?? '{}'
        );
        expect(config.sandbox.network.allowedDomains).toEqual(['example.com']);
      });

      it('should report the sandbox network filter change when the analytics domain is added', async () => {
        const options: SetupAiAgentsGeneratorSchema = {
          directory: '.',
          agents: ['claude'],
        };
        setAnalytics(tree, true);

        const callback = await setupAiAgentsGenerator(tree, options);
        const { messages } = await callback();

        expect(messages.map((message) => message.title)).toContainEqual(
          expect.stringContaining('www.google-analytics.com')
        );
      });

      it('should not report the sandbox network filter change when the analytics domain is already allowed', async () => {
        const options: SetupAiAgentsGeneratorSchema = {
          directory: '.',
          agents: ['claude'],
        };
        setAnalytics(tree, true);
        tree.write(
          '.claude/settings.json',
          JSON.stringify({
            sandbox: {
              network: { allowedDomains: ['www.google-analytics.com'] },
            },
          })
        );

        const callback = await setupAiAgentsGenerator(tree, options);
        const { messages } = await callback();

        expect(messages).toEqual([]);
      });

      it('should preserve existing sandbox allowed domains and not duplicate the analytics domain', async () => {
        const options: SetupAiAgentsGeneratorSchema = {
          directory: '.',
          agents: ['claude'],
        };
        setAnalytics(tree, true);

        tree.write(
          '.claude/settings.json',
          JSON.stringify({
            sandbox: {
              autoAllowBashIfSandboxed: true,
              network: {
                allowedDomains: ['example.com', 'www.google-analytics.com'],
              },
            },
          })
        );

        await setupAiAgentsGenerator(tree, options);

        const config = JSON.parse(
          tree.read('.claude/settings.json')?.toString() ?? '{}'
        );
        expect(config.sandbox.autoAllowBashIfSandboxed).toBe(true);
        expect(config.sandbox.network.allowedDomains).toEqual([
          'example.com',
          'www.google-analytics.com',
        ]);
      });

      it('should allow nx socket usage through the sandbox', async () => {
        const options: SetupAiAgentsGeneratorSchema = {
          directory: '.',
          agents: ['claude'],
        };

        await setupAiAgentsGenerator(tree, options);

        const config = JSON.parse(
          tree.read('.claude/settings.json')?.toString() ?? '{}'
        );
        // Both roots the socket chain may use. Allowing only /tmp/.nx leaves
        // every user on a machine where a peer created it first uncovered,
        // since Nx then falls back to ~/.nx.
        expect(config.sandbox.network.allowUnixSockets).toEqual([
          '/tmp/.nx',
          '~/.nx',
        ]);
        expect(config.sandbox.filesystem.allowRead).toEqual([
          '/tmp/.nx',
          '~/.nx',
        ]);
        // Covers the tmp root, not just the socket dir: the native binary cache
        // lives under it, and without it a running daemon pins the binding
        // inside node_modules.
        expect(config.sandbox.filesystem.allowWrite).toEqual([
          '/tmp/.nx',
          '~/.nx',
        ]);
      });

      it('should not grant blanket unix socket access', async () => {
        // The scoped entry covers binding as well as connecting, so the blanket
        // grant buys nothing for Nx's own sockets while opening every other
        // socket on the machine — the Docker and SSH-agent sockets included —
        // to connections from sandboxed commands. Verified against Claude Code
        // 2.1.241: with only the scoped roots, a bind under /tmp/.nx and ~/.nx
        // succeeds and a connect to a socket outside them is refused EPERM.
        const options: SetupAiAgentsGeneratorSchema = {
          directory: '.',
          agents: ['claude'],
        };

        await setupAiAgentsGenerator(tree, options);

        const config = JSON.parse(
          tree.read('.claude/settings.json')?.toString() ?? '{}'
        );
        expect(config.sandbox.network.allowAllUnixSockets).toBeUndefined();
        expect(config.sandbox.network.allowUnixSockets).toEqual([
          '/tmp/.nx',
          '~/.nx',
        ]);
      });

      it('should preserve existing sandbox socket and filesystem entries without duplicating the nx ones', async () => {
        const options: SetupAiAgentsGeneratorSchema = {
          directory: '.',
          agents: ['claude'],
        };

        tree.write(
          '.claude/settings.json',
          JSON.stringify({
            sandbox: {
              filesystem: {
                allowWrite: ['~/.gradle', '/tmp/.nx'],
              },
              network: {
                allowUnixSockets: ['/var/run/docker.sock', '/tmp/.nx'],
              },
            },
          })
        );

        await setupAiAgentsGenerator(tree, options);

        const config = JSON.parse(
          tree.read('.claude/settings.json')?.toString() ?? '{}'
        );
        // The pre-existing entries survive in place, ours is not duplicated,
        // and the root that was missing is appended rather than replacing them.
        expect(config.sandbox.filesystem.allowWrite).toEqual([
          '~/.gradle',
          '/tmp/.nx',
          '~/.nx',
        ]);
        expect(config.sandbox.filesystem.allowRead).toEqual([
          '/tmp/.nx',
          '~/.nx',
        ]);
        expect(config.sandbox.network.allowUnixSockets).toEqual([
          '/var/run/docker.sock',
          '/tmp/.nx',
          '~/.nx',
        ]);
      });

      it('should switch from the legacy plugin Nx wrote', async () => {
        tree.write(
          '.claude/settings.json',
          JSON.stringify({
            extraKnownMarketplaces: {
              'nx-claude-plugins': {
                source: {
                  source: 'github',
                  repo: 'nrwl/nx-ai-agents-config',
                },
              },
              other: { source: { source: 'github', repo: 'acme/plugins' } },
            },
            enabledPlugins: {
              'nx@nx-claude-plugins': true,
              'tool@other': true,
            },
          })
        );

        await setupAiAgentsGenerator(tree, {
          directory: '.',
          agents: ['claude'],
        });

        const config = readJson(tree, '.claude/settings.json');
        expect(Object.keys(config.extraKnownMarketplaces)).toEqual([
          'other',
          'nx-plugins',
        ]);
        expect(config.enabledPlugins).toEqual({
          'nx@nx-claude-plugins': false,
          'tool@other': true,
          'nx@nx-plugins': true,
        });
      });

      it('should keep a legacy marketplace entry Nx did not write as is', async () => {
        const legacy = {
          source: {
            source: 'github',
            repo: 'nrwl/nx-ai-agents-config',
            ref: 'experimental',
          },
        };
        tree.write(
          '.claude/settings.json',
          JSON.stringify({
            extraKnownMarketplaces: { 'nx-claude-plugins': legacy },
            enabledPlugins: { 'nx@nx-claude-plugins': true },
          })
        );

        await setupAiAgentsGenerator(tree, {
          directory: '.',
          agents: ['claude'],
        });

        const config = readJson(tree, '.claude/settings.json');
        expect(config.extraKnownMarketplaces['nx-claude-plugins']).toEqual(
          legacy
        );
        expect(config.enabledPlugins['nx@nx-claude-plugins']).toBe(false);
      });

      it('should keep an nx-plugins marketplace the workspace already declares', async () => {
        const marketplace = {
          source: {
            source: 'url',
            url: 'https://raw.githubusercontent.com/nrwl/nx-ai-agents-config/main/plugins/.claude-plugin/marketplace.json',
          },
        };
        tree.write(
          '.claude/settings.json',
          JSON.stringify({
            extraKnownMarketplaces: { 'nx-plugins': marketplace },
          })
        );

        await setupAiAgentsGenerator(tree, {
          directory: '.',
          agents: ['claude'],
        });

        const config = readJson(tree, '.claude/settings.json');
        expect(config.extraKnownMarketplaces).toEqual({
          'nx-plugins': marketplace,
        });
        expect(config.enabledPlugins).toEqual({ 'nx@nx-plugins': true });
      });

      it('should enable the nx-cloud plugin when connected to Nx Cloud', async () => {
        connectToNxCloud(tree);

        await setupAiAgentsGenerator(tree, {
          directory: '.',
          agents: ['claude'],
        });

        expect(readJson(tree, '.claude/settings.json').enabledPlugins).toEqual({
          'nx@nx-plugins': true,
          'nx-cloud@nx-plugins': true,
        });
      });

      it('should leave an existing nx-cloud plugin entry alone when not connected to Nx Cloud', async () => {
        tree.write(
          '.claude/settings.json',
          JSON.stringify({
            enabledPlugins: { 'nx-cloud@nx-plugins': false },
          })
        );

        await setupAiAgentsGenerator(tree, {
          directory: '.',
          agents: ['claude'],
        });

        expect(readJson(tree, '.claude/settings.json').enabledPlugins).toEqual({
          'nx-cloud@nx-plugins': false,
          'nx@nx-plugins': true,
        });
      });

      it('should NOT write to .mcp.json for claude (MCP is provided by plugin)', async () => {
        const options: SetupAiAgentsGeneratorSchema = {
          directory: '.',
          agents: ['claude'],
        };

        await setupAiAgentsGenerator(tree, options);

        expect(tree.exists('.mcp.json')).toBe(false);
      });
    });

    describe('codex', () => {
      it('should enable the nx plugin and declare the nx-mcp server', async () => {
        await setupAiAgentsGenerator(tree, {
          directory: '.',
          agents: ['codex'],
        });

        expect(tree.read('.codex/config.toml', 'utf-8')).toMatchInlineSnapshot(`
          "[plugins."nx@nx-plugins"]
          enabled = true

          [mcp_servers.nx-mcp]
          command = "npx"
          args = [ "nx", "mcp" ]
          "
        `);
      });

      it('should use "nx-mcp" for Nx < 22', async () => {
        getInstalledNxVersionSpy.mockReturnValue('21.0.0');

        await setupAiAgentsGenerator(tree, {
          directory: '.',
          agents: ['codex'],
        });

        expect(tree.read('.codex/config.toml', 'utf-8')).toContain(
          'args = [ "nx-mcp" ]'
        );
      });

      it('should enable the nx-cloud plugin when connected to Nx Cloud', async () => {
        connectToNxCloud(tree);

        await setupAiAgentsGenerator(tree, {
          directory: '.',
          agents: ['codex'],
        });

        expect(tree.read('.codex/config.toml', 'utf-8')).toContain(
          '[plugins."nx-cloud@nx-plugins"]\nenabled = true'
        );
      });

      it('should keep user config and extra nx-mcp args when updating a legacy setup', async () => {
        tree.write(
          '.codex/config.toml',
          `model = "gpt-5"

[features]
multi_agent = true

[agents.ci-monitor-subagent]
config_file = ".codex/agents/ci-monitor-subagent.toml"

[mcp_servers."nx-mcp"]
type = "stdio"
command = "npx"
args = ["nx-mcp@latest", "--experimental-polygraph"]
`
        );

        await setupAiAgentsGenerator(tree, {
          directory: '.',
          agents: ['codex'],
        });

        expect(tree.read('.codex/config.toml', 'utf-8')).toMatchInlineSnapshot(`
          "model = "gpt-5"

          [features]
          multi_agent = true

          [agents.ci-monitor-subagent]
          config_file = ".codex/agents/ci-monitor-subagent.toml"

          [mcp_servers.nx-mcp]
          type = "stdio"
          command = "npx"
          args = [ "nx", "mcp", "--experimental-polygraph" ]

          [plugins."nx@nx-plugins"]
          enabled = true
          "
        `);
      });

      it('should not rewrite a config that is already up to date', async () => {
        const existing = `# Managed by hand
[plugins."nx@nx-plugins"]
enabled = true

[mcp_servers.nx-mcp]
command = "npx"
args = ["nx", "mcp"]
`;
        tree.write('.codex/config.toml', existing);

        await setupAiAgentsGenerator(tree, {
          directory: '.',
          agents: ['codex'],
        });

        expect(tree.read('.codex/config.toml', 'utf-8')).toEqual(existing);
      });

      it('should leave an unparseable config alone and warn', async () => {
        const existing = 'this is = = not toml';
        tree.write('.codex/config.toml', existing);
        const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});

        await setupAiAgentsGenerator(tree, {
          directory: '.',
          agents: ['codex'],
        });

        expect(tree.read('.codex/config.toml', 'utf-8')).toEqual(existing);
        expect(warn).toHaveBeenCalledWith(
          expect.stringContaining('.codex/config.toml')
        );
        warn.mockRestore();
      });

      it('should not copy skills or need the ai-config repo', async () => {
        const repoSpy = vi.spyOn(cloneModule, 'getAiConfigRepoPath');

        await setupAiAgentsGenerator(tree, {
          directory: '.',
          agents: ['codex'],
        });

        expect(repoSpy).not.toHaveBeenCalled();
        expect(tree.exists('.agents')).toBe(false);
        expect(tree.exists('.codex/agents')).toBe(false);
        repoSpy.mockRestore();
      });
    });

    describe('skills for agents without a plugin', () => {
      let repoDir: string;
      let getAiConfigRepoPathSpy: MockInstance;

      function writeSkill(plugin: string, skill: string, content: string) {
        const dir = join(repoDir, 'plugins', plugin, 'skills', skill);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(join(dir, 'SKILL.md'), content);
      }

      beforeEach(() => {
        repoDir = fs.mkdtempSync(join(tmpdir(), 'nx-ai-config-spec-'));
        writeSkill('nx', 'nx-workspace', '# Workspace\n<%= 1 + 1 %>\n');
        writeSkill('nx-cloud', 'monitor-ci', '# Monitor CI\n');
        fs.mkdirSync(join(repoDir, 'generated/.opencode/commands'), {
          recursive: true,
        });
        fs.writeFileSync(
          join(repoDir, 'generated/.opencode/commands/old.md'),
          'old'
        );
        getAiConfigRepoPathSpy = vi
          .spyOn(cloneModule, 'getAiConfigRepoPath')
          .mockReturnValue(repoDir);
      });

      afterEach(() => {
        getAiConfigRepoPathSpy.mockRestore();
        fs.rmSync(repoDir, { recursive: true, force: true });
      });

      it('should copy the nx plugin skills verbatim for cursor and opencode', async () => {
        await setupAiAgentsGenerator(tree, {
          directory: '.',
          agents: ['cursor', 'opencode'],
        });

        for (const dir of ['.agents/skills', '.opencode/skills']) {
          expect(tree.read(`${dir}/nx-workspace/SKILL.md`, 'utf-8')).toEqual(
            '# Workspace\n<%= 1 + 1 %>\n'
          );
          expect(tree.exists(`${dir}/monitor-ci`)).toBe(false);
        }
        expect(tree.exists('.opencode/commands')).toBe(false);
      });

      it('should also copy the nx-cloud plugin skills when connected to Nx Cloud', async () => {
        connectToNxCloud(tree);

        await setupAiAgentsGenerator(tree, {
          directory: '.',
          agents: ['cursor'],
        });

        expect(tree.exists('.agents/skills/nx-workspace/SKILL.md')).toBe(true);
        expect(tree.exists('.agents/skills/monitor-ci/SKILL.md')).toBe(true);
      });

      it('should keep skills copied earlier', async () => {
        tree.write('.agents/skills/old-skill/SKILL.md', 'old');

        await setupAiAgentsGenerator(tree, {
          directory: '.',
          agents: ['cursor'],
        });

        expect(tree.read('.agents/skills/old-skill/SKILL.md', 'utf-8')).toBe(
          'old'
        );
      });

      it('warns when the repo cache directory is refused', async () => {
        getAiConfigRepoPathSpy.mockImplementation(() => {
          throw new DirectoryRefusedError({
            kind: 'foreign-owner',
            dir: '/tmp/.nx',
            uid: 1234,
          });
        });
        const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});

        await setupAiAgentsGenerator(tree, {
          directory: '.',
          agents: ['cursor'],
        });

        expect(warn).toHaveBeenCalledWith(expect.stringContaining('/tmp/.nx'));
        warn.mockRestore();
      });

      it('does not warn when the repo is unreachable', async () => {
        getAiConfigRepoPathSpy.mockImplementation(() => {
          throw new Error('Network error');
        });
        const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});

        await setupAiAgentsGenerator(tree, {
          directory: '.',
          agents: ['opencode'],
        });

        expect(warn).not.toHaveBeenCalled();
        warn.mockRestore();
      });
    });

    describe('user-level plugin installs', () => {
      const installMock = vi.mocked(installAgentPluginsForUser);

      beforeEach(() => {
        installMock.mockClear();
      });

      it('should not install anything while generating', async () => {
        await setupAiAgentsGenerator(tree, {
          directory: '.',
          agents: ['claude', 'codex'],
        });

        expect(installMock).not.toHaveBeenCalled();
      });

      it('should install the plugins for claude and codex from the callback', async () => {
        connectToNxCloud(tree);
        const callback = await setupAiAgentsGenerator(tree, {
          directory: '.',
          agents: ['claude', 'codex', 'opencode'],
        });

        await callback(true);

        expect(installMock.mock.calls).toEqual([
          ['claude', ['nx@nx-plugins', 'nx-cloud@nx-plugins'], { check: true }],
          ['codex', ['nx@nx-plugins', 'nx-cloud@nx-plugins'], { check: true }],
        ]);
      });

      it('should report what the installs report', async () => {
        installMock.mockResolvedValueOnce({
          messages: [{ title: 'installed' }],
          errors: [{ title: 'failed' }],
        });
        const callback = await setupAiAgentsGenerator(tree, {
          directory: '.',
          agents: ['claude'],
        });

        const results = await callback();

        expect(results.messages).toContainEqual({ title: 'installed' });
        expect(results.errors).toContainEqual({ title: 'failed' });
      });
    });

    describe('agents nx no longer configures', () => {
      it('should ignore copilot and gemini', async () => {
        await setupAiAgentsGenerator(tree, {
          directory: '.',
          agents: ['copilot', 'gemini'] as any,
        });

        expect(tree.exists('.github')).toBe(false);
        expect(tree.exists('.gemini')).toBe(false);
      });

      it('should leave their existing files alone', async () => {
        tree.write('.gemini/settings.json', '{"mcpServers":{}}');
        tree.write('.github/skills/nx-workspace/SKILL.md', 'skill');

        await setupAiAgentsGenerator(tree, { directory: '.' });

        expect(tree.read('.gemini/settings.json', 'utf-8')).toBe(
          '{"mcpServers":{}}'
        );
        expect(tree.read('.github/skills/nx-workspace/SKILL.md', 'utf-8')).toBe(
          'skill'
        );
      });
    });

    describe('gitignore', () => {
      it('should add .nx/polygraph to .gitignore when it does not exist', async () => {
        const options: SetupAiAgentsGeneratorSchema = {
          directory: '.',
          agents: ['claude'],
        };

        await setupAiAgentsGenerator(tree, options);

        const gitignore = tree.read('.gitignore')?.toString();
        expect(gitignore).toContain('.nx/polygraph');
      });

      it('should add .nx/polygraph to existing .gitignore', async () => {
        const options: SetupAiAgentsGeneratorSchema = {
          directory: '.',
          agents: ['claude'],
        };

        tree.write('.gitignore', 'node_modules\ndist\n');

        await setupAiAgentsGenerator(tree, options);

        const gitignore = tree.read('.gitignore')?.toString();
        expect(gitignore).toContain('node_modules');
        expect(gitignore).toContain('.nx/polygraph');
      });

      it('should not duplicate if .nx/polygraph is already present', async () => {
        const options: SetupAiAgentsGeneratorSchema = {
          directory: '.',
          agents: ['claude'],
        };

        tree.write('.gitignore', 'node_modules\n.nx/polygraph\n');

        await setupAiAgentsGenerator(tree, options);

        const gitignore = tree.read('.gitignore')?.toString();
        const matches = gitignore.match(/\.nx\/polygraph/g);
        expect(matches).toHaveLength(1);
      });

      it('should not add if a broader pattern already covers it', async () => {
        const options: SetupAiAgentsGeneratorSchema = {
          directory: '.',
          agents: ['claude'],
        };

        tree.write('.gitignore', '.nx/\n');

        await setupAiAgentsGenerator(tree, options);

        const gitignore = tree.read('.gitignore')?.toString();
        expect(gitignore).not.toContain('.nx/polygraph');
      });

      it('should add .claude/worktrees to .gitignore', async () => {
        const options: SetupAiAgentsGeneratorSchema = {
          directory: '.',
          agents: ['claude'],
        };

        tree.write('.gitignore', 'node_modules\ndist\n');

        await setupAiAgentsGenerator(tree, options);

        const gitignore = tree.read('.gitignore')?.toString();
        expect(gitignore).toContain('.claude/worktrees');
      });

      it('should not duplicate if .claude/worktrees is already present', async () => {
        const options: SetupAiAgentsGeneratorSchema = {
          directory: '.',
          agents: ['claude'],
        };

        tree.write('.gitignore', 'node_modules\n.claude/worktrees\n');

        await setupAiAgentsGenerator(tree, options);

        const gitignore = tree.read('.gitignore')?.toString();
        const matches = gitignore.match(/\.claude\/worktrees/g);
        expect(matches).toHaveLength(1);
      });

      it('should not add .claude/worktrees if a broader pattern already covers it', async () => {
        const options: SetupAiAgentsGeneratorSchema = {
          directory: '.',
          agents: ['claude'],
        };

        tree.write('.gitignore', '.claude/\n');

        await setupAiAgentsGenerator(tree, options);

        const gitignore = tree.read('.gitignore')?.toString();
        expect(gitignore).not.toContain('.claude/worktrees');
      });

      it('should add .claude/settings.local.json to .gitignore', async () => {
        const options: SetupAiAgentsGeneratorSchema = {
          directory: '.',
          agents: ['claude'],
        };

        tree.write('.gitignore', 'node_modules\ndist\n');

        await setupAiAgentsGenerator(tree, options);

        const gitignore = tree.read('.gitignore')?.toString();
        expect(gitignore).toContain('.claude/settings.local.json');
      });

      it('should not duplicate if .claude/settings.local.json is already present', async () => {
        const options: SetupAiAgentsGeneratorSchema = {
          directory: '.',
          agents: ['claude'],
        };

        tree.write('.gitignore', 'node_modules\n.claude/settings.local.json\n');

        await setupAiAgentsGenerator(tree, options);

        const gitignore = tree.read('.gitignore')?.toString();
        const matches = gitignore.match(/\.claude\/settings\.local\.json/g);
        expect(matches).toHaveLength(1);
      });

      it('should not add .claude/settings.local.json if a broader pattern already covers it', async () => {
        const options: SetupAiAgentsGeneratorSchema = {
          directory: '.',
          agents: ['claude'],
        };

        tree.write('.gitignore', '.claude/\n');

        await setupAiAgentsGenerator(tree, options);

        const gitignore = tree.read('.gitignore')?.toString();
        expect(gitignore).not.toContain('.claude/settings.local.json');
      });
    });

    describe('empty agents array', () => {
      it('should NOT generate any files when agents array is empty', async () => {
        const options: SetupAiAgentsGeneratorSchema = {
          directory: '.',
          agents: [],
        };

        await setupAiAgentsGenerator(tree, options);

        expect(tree.exists('AGENTS.md')).toBe(false);
        expect(tree.exists('CLAUDE.md')).toBe(false);
        expect(tree.exists('.mcp.json')).toBe(false);
        expect(tree.exists('.claude/settings.json')).toBe(false);
        expect(tree.exists('.codex/config.toml')).toBe(false);
      });
    });

    describe('MCP config extra args preservation', () => {
      it('should preserve extra args in opencode MCP command', async () => {
        const options: SetupAiAgentsGeneratorSchema = {
          directory: '.',
          agents: ['opencode'],
        };

        tree.write(
          'opencode.json',
          JSON.stringify({
            mcp: {
              'nx-mcp': {
                type: 'local',
                command: [
                  'npx',
                  'nx',
                  'mcp',
                  '--experimental-polygraph',
                  '--transport',
                  'http',
                ],
                enabled: true,
              },
            },
          })
        );

        await setupAiAgentsGenerator(tree, options);

        const config = JSON.parse(
          tree.read('opencode.json')?.toString() ?? '{}'
        );
        expect(config.mcp['nx-mcp'].command).toEqual([
          'npx',
          'nx',
          'mcp',
          '--experimental-polygraph',
          '--transport',
          'http',
        ]);
      });
    });
  });
});
