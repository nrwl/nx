import type { MockInstance } from 'vitest';
import { createTreeWithEmptyWorkspace } from '../../generators/testing-utils/create-tree-with-empty-workspace';
import { Tree } from '../../generators/tree';

import { setupAiAgentsGenerator } from './set-up-ai-agents';
import { SetupAiAgentsGeneratorSchema } from './schema';
import { readJson, updateJson } from '../../generators/utils/json';
import { NX_ALLOWLIST_ROOTS } from '../constants';
import * as installedNxVersionUtils from '../../utils/installed-nx-version';
import { logger } from '../../utils/logger';
import * as provenance from '../../utils/provenance';
import * as packageJsonUtils from '../../utils/package-json';
import { TempFs } from '../../internal-testing-utils/temp-fs';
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
  let originalDoNotTrack: string | undefined;

  beforeEach(() => {
    // No formatter: these assertions compare against the exact string the
    // generator builds, so any formatting in the loop breaks them.
    tree = createTreeWithEmptyWorkspace({ formatter: 'none' });
    // Use local implementation instead of fetching from latest
    process.env.NX_AI_FILES_USE_LOCAL = 'true';
    originalDoNotTrack = process.env.DO_NOT_TRACK;
    delete process.env.DO_NOT_TRACK;

    // Mock getInstalledNxVersion to return Nx 22+ by default
    // This ensures existing tests pass by defaulting to the new format
    getInstalledNxVersionSpy = vi
      .spyOn(installedNxVersionUtils, 'getInstalledNxVersion')
      .mockReturnValue('22.0.0');
  });

  afterEach(() => {
    delete process.env.NX_AI_FILES_USE_LOCAL;
    if (originalDoNotTrack === undefined) {
      delete process.env.DO_NOT_TRACK;
    } else {
      process.env.DO_NOT_TRACK = originalDoNotTrack;
    }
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

  it('loads the downloaded generator through the package exports map', async () => {
    delete process.env.NX_AI_FILES_USE_LOCAL;
    const install = new TempFs('nx-downloaded-generator-', false);
    const cleanup = vi.fn().mockResolvedValue(undefined);
    const provenanceSpy = vi
      .spyOn(provenance, 'resolveVersionWithProvenance')
      .mockResolvedValue('1.0.0');
    const installSpy = vi
      .spyOn(packageJsonUtils, 'installPackageToTmp')
      .mockReturnValue({ tempDir: install.tempDir, cleanup });

    try {
      await install.createFiles({
        'node_modules/nx/package.json': JSON.stringify({
          name: 'nx',
          exports: { './src/*.js': './dist/src/*.js' },
        }),
        'node_modules/nx/dist/src/ai/set-up-ai-agents/set-up-ai-agents.js':
          'exports.setupAiAgentsGenerator = async (tree) => { tree.write("downloaded.txt", "downloaded"); };',
      });
      await setupAiAgentsGenerator(tree, { directory: '.' });
      expect(tree.read('downloaded.txt', 'utf-8')).toBe('downloaded');
      expect(cleanup).toHaveBeenCalledOnce();
    } finally {
      install.cleanup();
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
              source: 'url',
              url: 'https://raw.githubusercontent.com/nrwl/nx-ai-agents-config/main/plugins/.claude-plugin/marketplace.json',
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
              source: 'url',
              url: 'https://raw.githubusercontent.com/nrwl/nx-ai-agents-config/main/plugins/.claude-plugin/marketplace.json',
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
            url: 'https://raw.githubusercontent.com/my-org/nx-ai-agents-config/main/plugins/.claude-plugin/marketplace.json',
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

      it('should replace the github source with a path that pre-release versions wrote', async () => {
        tree.write(
          '.claude/settings.json',
          JSON.stringify({
            extraKnownMarketplaces: {
              'nx-plugins': {
                source: {
                  source: 'github',
                  repo: 'nrwl/nx-ai-agents-config',
                  path: 'plugins/.claude-plugin/marketplace.json',
                },
              },
            },
          })
        );

        await setupAiAgentsGenerator(tree, {
          directory: '.',
          agents: ['claude'],
        });

        expect(
          readJson(tree, '.claude/settings.json').extraKnownMarketplaces
        ).toEqual({
          'nx-plugins': {
            source: {
              source: 'url',
              url: 'https://raw.githubusercontent.com/nrwl/nx-ai-agents-config/main/plugins/.claude-plugin/marketplace.json',
            },
          },
        });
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

      it('should keep the nx-cloud plugin off when the workspace turned it off', async () => {
        connectToNxCloud(tree);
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

      it('should turn the nx plugin on even when the workspace turned it off', async () => {
        tree.write(
          '.claude/settings.json',
          JSON.stringify({ enabledPlugins: { 'nx@nx-plugins': false } })
        );

        await setupAiAgentsGenerator(tree, {
          directory: '.',
          agents: ['claude'],
        });

        expect(readJson(tree, '.claude/settings.json').enabledPlugins).toEqual({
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

      it('should keep the nx-cloud plugin off when the workspace turned it off', async () => {
        connectToNxCloud(tree);
        tree.write(
          '.codex/config.toml',
          '[plugins."nx-cloud@nx-plugins"]\nenabled = false\n'
        );

        await setupAiAgentsGenerator(tree, {
          directory: '.',
          agents: ['codex'],
        });

        const config = tree.read('.codex/config.toml', 'utf-8');
        expect(config).toContain(
          '[plugins."nx-cloud@nx-plugins"]\nenabled = false'
        );
        expect(config).toContain('[plugins."nx@nx-plugins"]\nenabled = true');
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

      it('should remove the Nx skills copied into .agents/skills by earlier versions', async () => {
        tree.write('.agents/skills/nx-workspace/SKILL.md', 'old');
        tree.write('.agents/skills/my-skill/SKILL.md', 'mine');
        tree.write('.codex/agents/ci-monitor-subagent.toml', 'agent');

        await setupAiAgentsGenerator(tree, {
          directory: '.',
          agents: ['codex'],
        });

        expect(tree.exists('.agents/skills/nx-workspace')).toBe(false);
        expect(tree.exists('.agents/skills/my-skill/SKILL.md')).toBe(true);
        expect(tree.exists('.codex/agents/ci-monitor-subagent.toml')).toBe(
          true
        );
      });

      it('should leave .agents/skills alone without Codex', async () => {
        tree.write('.agents/skills/nx-workspace/SKILL.md', 'old');

        await setupAiAgentsGenerator(tree, {
          directory: '.',
          agents: ['claude'],
        });

        expect(tree.exists('.agents/skills/nx-workspace/SKILL.md')).toBe(true);
      });
    });

    describe('opencode', () => {
      const nxSpec = 'github:nrwl/nx-ai-agents-config#main::path:plugins/nx';
      const nxCloudSpec =
        'github:nrwl/nx-ai-agents-config#main::path:plugins/nx-cloud';
      const nxWrittenServer = {
        type: 'local',
        command: ['npx', 'nx', 'mcp'],
        enabled: true,
      };

      it('should create opencode.json with the nx plugin', async () => {
        await setupAiAgentsGenerator(tree, {
          directory: '.',
          agents: ['opencode'],
        });

        expect(readJson(tree, 'opencode.json')).toEqual({
          $schema: 'https://opencode.ai/config.json',
          plugins: [nxSpec],
        });
        expect(tree.exists('.opencode')).toBe(false);
      });

      it('should add the nx-cloud plugin when connected to Nx Cloud', async () => {
        connectToNxCloud(tree);

        await setupAiAgentsGenerator(tree, {
          directory: '.',
          agents: ['opencode'],
        });

        expect(readJson(tree, 'opencode.json').plugins).toEqual([
          nxSpec,
          nxCloudSpec,
        ]);
      });

      it('should replace the nx-mcp server Nx wrote and keep the rest', async () => {
        tree.write(
          'opencode.json',
          JSON.stringify({
            model: 'anthropic/claude-sonnet-5-5',
            plugins: ['opencode-acme-plugin'],
            mcp: {
              'nx-mcp': nxWrittenServer,
              playwright: { type: 'local', command: ['npx', 'playwright'] },
            },
          })
        );

        await setupAiAgentsGenerator(tree, {
          directory: '.',
          agents: ['opencode'],
        });

        expect(readJson(tree, 'opencode.json')).toEqual({
          model: 'anthropic/claude-sonnet-5-5',
          plugins: ['opencode-acme-plugin', nxSpec],
          mcp: {
            playwright: { type: 'local', command: ['npx', 'playwright'] },
          },
        });
      });

      it('should remove the mcp key when it only held the server Nx wrote', async () => {
        tree.write(
          'opencode.json',
          JSON.stringify({ mcp: { 'nx-mcp': nxWrittenServer } })
        );

        await setupAiAgentsGenerator(tree, {
          directory: '.',
          agents: ['opencode'],
        });

        expect(readJson(tree, 'opencode.json')).toEqual({ plugins: [nxSpec] });
      });

      it('should keep an nx-mcp server with extra args', async () => {
        const server = {
          type: 'local',
          command: ['npx', 'nx', 'mcp', '--experimental-polygraph'],
          enabled: true,
        };
        tree.write(
          'opencode.json',
          JSON.stringify({ mcp: { 'nx-mcp': server } })
        );

        await setupAiAgentsGenerator(tree, {
          directory: '.',
          agents: ['opencode'],
        });

        expect(readJson(tree, 'opencode.json').mcp).toEqual({
          'nx-mcp': server,
        });
      });

      it('should update an existing opencode.jsonc and keep its comments', async () => {
        tree.write(
          'opencode.jsonc',
          `{
  // The default model.
  "model": "anthropic/claude-sonnet-5-5",
  "mcp": {
    "nx-mcp": { "type": "local", "command": ["npx", "nx-mcp@latest"], "enabled": true },
  },
}
`
        );

        await setupAiAgentsGenerator(tree, {
          directory: '.',
          agents: ['opencode'],
        });

        const text = tree.read('opencode.jsonc', 'utf-8');
        expect(text).toContain('// The default model.');
        expect(text).not.toContain('nx-mcp');
        expect(readJson(tree, 'opencode.jsonc')).toEqual({
          model: 'anthropic/claude-sonnet-5-5',
          plugins: [nxSpec],
        });
        expect(tree.exists('opencode.json')).toBe(false);
      });

      it('should remove the server Nx wrote from opencode.json when the plugins go into opencode.jsonc', async () => {
        tree.write('opencode.jsonc', '{}');
        tree.write(
          'opencode.json',
          JSON.stringify({ mcp: { 'nx-mcp': nxWrittenServer } })
        );

        await setupAiAgentsGenerator(tree, {
          directory: '.',
          agents: ['opencode'],
        });

        expect(readJson(tree, 'opencode.jsonc')).toEqual({ plugins: [nxSpec] });
        expect(readJson(tree, 'opencode.json')).toEqual({});
      });

      it('should keep an nx plugin entry that follows another branch', async () => {
        const branchSpec =
          'github:nrwl/nx-ai-agents-config#some-branch::path:plugins/nx';
        tree.write('opencode.json', JSON.stringify({ plugins: [branchSpec] }));
        const before = tree.read('opencode.json', 'utf-8');

        await setupAiAgentsGenerator(tree, {
          directory: '.',
          agents: ['opencode'],
        });

        expect(tree.read('opencode.json', 'utf-8')).toEqual(before);
      });

      it('should leave an unparseable config alone and warn', async () => {
        tree.write('opencode.json', '{ not json');
        const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});

        await setupAiAgentsGenerator(tree, {
          directory: '.',
          agents: ['opencode'],
        });

        expect(tree.read('opencode.json', 'utf-8')).toEqual('{ not json');
        expect(warn).toHaveBeenCalledWith(
          expect.stringContaining('opencode.json')
        );
        warn.mockRestore();
      });

      it('should remove the Nx skills copied by earlier versions', async () => {
        tree.write('.opencode/skills/nx-workspace/SKILL.md', 'old');
        tree.write('.opencode/skills/ci-monitor/SKILL.md', 'old');
        tree.write('.opencode/skills/polygraph/SKILL.md', 'other plugin');
        tree.write('.opencode/skills/my-skill/SKILL.md', 'mine');
        tree.write('.opencode/agents/ci-monitor-subagent.md', 'agent');

        const callback = await setupAiAgentsGenerator(tree, {
          directory: '.',
          agents: ['opencode'],
        });

        expect(tree.exists('.opencode/skills/nx-workspace')).toBe(false);
        expect(tree.exists('.opencode/skills/ci-monitor')).toBe(false);
        expect(tree.exists('.opencode/skills/polygraph/SKILL.md')).toBe(true);
        expect(tree.exists('.opencode/skills/my-skill/SKILL.md')).toBe(true);
        expect(tree.exists('.opencode/agents/ci-monitor-subagent.md')).toBe(
          true
        );
        expect((await callback()).messages).toContainEqual({
          title:
            'Removed the Nx skills earlier versions copied into .opencode/skills. The Nx plugins provide them now.',
        });
        expect((await callback(true)).messages).toEqual([]);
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

      it('should not install a plugin the workspace turned off, and change nothing on the next run', async () => {
        connectToNxCloud(tree);
        tree.write(
          '.claude/settings.json',
          JSON.stringify({
            enabledPlugins: { 'nx-cloud@nx-plugins': false },
          })
        );
        tree.write(
          '.codex/config.toml',
          '[plugins."nx-cloud@nx-plugins"]\nenabled = false\n'
        );
        await setupAiAgentsGenerator(tree, {
          directory: '.',
          agents: ['claude', 'codex'],
        });
        const claudeSettings = tree.read('.claude/settings.json', 'utf-8');
        const codexConfig = tree.read('.codex/config.toml', 'utf-8');

        const callback = await setupAiAgentsGenerator(tree, {
          directory: '.',
          agents: ['claude', 'codex'],
        });
        await callback(true);

        expect(tree.read('.claude/settings.json', 'utf-8')).toBe(
          claudeSettings
        );
        expect(tree.read('.codex/config.toml', 'utf-8')).toBe(codexConfig);
        expect(installMock.mock.calls).toEqual([
          ['claude', ['nx@nx-plugins'], { check: true }],
          ['codex', ['nx@nx-plugins'], { check: true }],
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
      it('should ignore copilot, cursor and gemini', async () => {
        await setupAiAgentsGenerator(tree, {
          directory: '.',
          agents: ['copilot', 'cursor', 'gemini'] as any,
        });

        expect(tree.exists('.github')).toBe(false);
        expect(tree.exists('.gemini')).toBe(false);
        expect(tree.exists('.cursor')).toBe(false);
        expect(tree.exists('.agents')).toBe(false);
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
  });
});
