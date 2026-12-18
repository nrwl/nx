import { readFileSync } from 'fs';
import { join } from 'path';
import { major } from 'semver';
import { isDeepStrictEqual } from 'util';
import TOML from 'smol-toml';
import { formatChangedFiles } from '../../generators/internal-utils/format-changed-files';
import { Tree } from '../../generators/tree';
import { readJson, updateJson, writeJson } from '../../generators/utils/json';
import { readNxJson } from '../../generators/utils/nx-json';
import { isAnalyticsEnabled } from '../../utils/analytics-enabled';
import { isNxCloudConfigured } from '../../utils/nx-cloud-utils';
import {
  CLIErrorMessageConfig,
  CLINoteMessageConfig,
} from '../../utils/output';
import {
  installPackageToTmp,
  resolveWithoutCachePollution,
} from '../../utils/package-json';
import { detectPackageManager } from '../../utils/package-manager';
import { addEntryToGitIgnore } from '../../utils/ignore';
import { resolveVersionWithProvenance } from '../../utils/provenance';
import { workspaceRoot } from '../../utils/workspace-root';
import { getInstalledNxVersion } from '../../utils/installed-nx-version';
import {
  AI_AGENTS_CONFIG_REPO,
  analyticsDomain,
  CLAUDE_MARKETPLACE_URL,
  claudeMcpJsonPath,
  COPIED_NX_SKILLS,
  LEGACY_CLAUDE_MARKETPLACE,
  LEGACY_CLAUDE_NX_PLUGIN,
  NX_ALLOWLIST_ROOTS,
  NX_CLOUD_PLUGIN,
  NX_PLUGIN,
  NX_PLUGINS_MARKETPLACE,
} from '../constants';
import { logger } from '../../utils/logger';
import { Agent, supportedAgents } from '../utils';
import {
  installAgentPluginsForUser,
  InstallContext,
} from './install-agent-plugins';
import { writeOpencodeConfig } from './opencode-config';
import { removeNxRulesBlocks } from './remove-nx-rules-blocks';
import {
  NormalizedSetupAiAgentsGeneratorSchema,
  SetupAiAgentsGeneratorSchema,
} from './schema';
import { handleImport } from '../../utils/handle-import';

export type ModificationResults = {
  messages: CLINoteMessageConfig[];
  errors: CLIErrorMessageConfig[];
};

/**
 * Best-effort fallback when `getInstalledNxVersion()` can't find an
 * installed nx — read the version declared in the workspace's
 * `package.json` (devDependencies/dependencies), stripping any semver
 * range prefix, and finally a sane default.
 */
function getDeclaredNxVersionOrDefault(): string {
  try {
    const workspacePackageJson = JSON.parse(
      readFileSync(join(workspaceRoot, 'package.json'), 'utf-8')
    );
    const declared =
      workspacePackageJson.devDependencies?.nx ||
      workspacePackageJson.dependencies?.nx;
    if (declared) {
      return declared.replace(/^[\^~>=<]+/, '');
    }
  } catch {
    // fall through to default
  }
  return '22.0.0';
}

export async function setupAiAgentsGenerator(
  tree: Tree,
  options: SetupAiAgentsGeneratorSchema,
  inner = false
): Promise<(check?: boolean) => Promise<ModificationResults>> {
  const normalizedOptions: NormalizedSetupAiAgentsGeneratorSchema =
    normalizeOptions(options);

  // Use environment variable to force local execution
  if (process.env.NX_AI_FILES_USE_LOCAL === 'true' || inner) {
    return await setupAiAgentsGeneratorImpl(tree, normalizedOptions);
  }

  try {
    const version = await resolveVersionWithProvenance(
      'nx',
      normalizedOptions.packageVersion,
      tree.root
    );

    const { tempDir, cleanup } = installPackageToTmp(
      'nx',
      version,
      detectPackageManager(tree.root)
    );

    const modulePath = resolveWithoutCachePollution(
      'nx/src/ai/set-up-ai-agents/set-up-ai-agents.js',
      [tempDir]
    );

    const module = await handleImport(modulePath);
    const setupAiAgentsGeneratorResult = await module.setupAiAgentsGenerator(
      tree,
      normalizedOptions,
      true
    );
    await cleanup();
    return setupAiAgentsGeneratorResult;
  } catch (error) {
    return await setupAiAgentsGeneratorImpl(tree, normalizedOptions);
  }
}

function normalizeOptions(
  options: SetupAiAgentsGeneratorSchema
): NormalizedSetupAiAgentsGeneratorSchema {
  return {
    directory: options.directory,
    packageVersion: options.packageVersion ?? 'latest',
    // Older Nx versions run this implementation from the latest release and
    // may still pass agents it no longer configures, such as cursor or gemini.
    agents: (options.agents ?? [...supportedAgents]).filter((a) =>
      supportedAgents.includes(a)
    ),
  };
}

export async function setupAiAgentsGeneratorImpl(
  tree: Tree,
  options: NormalizedSetupAiAgentsGeneratorSchema
): Promise<() => Promise<ModificationResults>> {
  const hasAgent = (agent: Agent) => options.agents.includes(agent);
  const nxVersion = getInstalledNxVersion() ?? getDeclaredNxVersionOrDefault();
  const nxJson = readNxJson(tree);
  const analyticsEnabled = isAnalyticsEnabled(nxJson);
  const connectedToNxCloud = !!nxJson && isNxCloudConfigured(nxJson);
  const plugins = connectedToNxCloud
    ? [NX_PLUGIN, NX_CLOUD_PLUGIN]
    : [NX_PLUGIN];
  let addedAnalyticsDomain = false;
  // The plugins each agent installs for the user: those the workspace enables.
  const userPlugins: Partial<Record<'claude' | 'codex', string[]>> = {};

  removeNxRulesBlocks(tree, options.directory);

  if (hasAgent('claude')) {
    // Configure Claude plugin via marketplace (plugin includes MCP server)
    const claudeSettingsPath = join(
      options.directory,
      '.claude',
      'settings.json'
    );
    if (!tree.exists(claudeSettingsPath)) {
      writeJson(tree, claudeSettingsPath, {});
    }
    const allowedDomains: string[] | undefined = readJson(
      tree,
      claudeSettingsPath
    ).sandbox?.network?.allowedDomains;
    addedAnalyticsDomain =
      analyticsEnabled && !allowedDomains?.includes(analyticsDomain);
    updateJson(tree, claudeSettingsPath, (json) => {
      const enabledPlugins = claudeEnabledPlugins(json.enabledPlugins, plugins);
      userPlugins.claude = plugins.filter((p) => enabledPlugins[p]);
      return {
        ...json,
        extraKnownMarketplaces: claudeMarketplaces(json.extraKnownMarketplaces),
        enabledPlugins,
        // Allow Nx unix socket usage (daemon, plugin workers, forked processes)
        // through Claude Code's sandbox, and analytics requests when the
        // workspace has them on. Nx also copies its native binary into a cache
        // under the same fixed tmp root before loading it, so the read/write
        // grants cover that too. The root is a fixed /tmp path on macOS and
        // Linux, so these entries are machine-independent and safe to commit.
        sandbox: {
          ...json.sandbox,
          filesystem: {
            ...json.sandbox?.filesystem,
            allowRead: withEntries(
              json.sandbox?.filesystem?.allowRead,
              ...NX_ALLOWLIST_ROOTS
            ),
            // Covers the whole tmp root, not just the socket dir: the native
            // binary cache lives under it too, and without the cache a running
            // daemon keeps an open handle on the binding inside node_modules,
            // which blocks reinstalling or rebuilding dependencies. What keeps
            // users apart is not this allowlist but the 0700 per-uid directories
            // Nx verifies on every use (see ensureOwnedPrivateDir).
            allowWrite: withEntries(
              json.sandbox?.filesystem?.allowWrite,
              ...NX_ALLOWLIST_ROOTS
            ),
          },
          network: {
            ...json.sandbox?.network,
            // Egress follows the workspace's analytics opt-in (#36663). The
            // socket grant does not: Nx needs its sockets either way.
            ...(analyticsEnabled
              ? {
                  allowedDomains: withEntries(
                    json.sandbox?.network?.allowedDomains,
                    analyticsDomain
                  ),
                }
              : {}),
            // Covers binding as well as connecting, so a fresh daemon, a plugin
            // worker and a forked task can each create their own socket under
            // these roots. Deliberately scoped rather than `allowAllUnixSockets`,
            // which grants connect access to every socket on the machine —
            // including the Docker and SSH-agent sockets — and grants nothing
            // extra for creating Nx's own.
            allowUnixSockets: withEntries(
              json.sandbox?.network?.allowUnixSockets,
              ...NX_ALLOWLIST_ROOTS
            ),
          },
        },
      };
    });

    // Clean up .mcp.json (nx-mcp now handled by plugin)
    const mcpJsonPath = claudeMcpJsonPath(options.directory);
    if (tree.exists(mcpJsonPath)) {
      try {
        const mcpJsonContents = readJson(tree, mcpJsonPath);
        if (mcpJsonContents?.mcpServers?.['nx-mcp']) {
          const serverKeys = Object.keys(mcpJsonContents.mcpServers || {});
          if (serverKeys.length === 1 && serverKeys[0] === 'nx-mcp') {
            // nx-mcp is the only server, delete the file
            tree.delete(mcpJsonPath);
          } else {
            // Other servers exist, just remove nx-mcp entry
            delete mcpJsonContents.mcpServers['nx-mcp'];
            writeJson(tree, mcpJsonPath, mcpJsonContents);
          }
        }
      } catch {
        // Ignore errors reading .mcp.json
      }
    }
  }

  if (hasAgent('codex')) {
    const codexTomlPath = join(options.directory, '.codex', 'config.toml');
    userPlugins.codex = writeCodexConfig(
      tree,
      codexTomlPath,
      nxVersion,
      plugins
    );
  }

  if (hasAgent('opencode')) {
    writeOpencodeConfig(tree, options.directory, plugins);
  }

  // Codex reads `.agents/skills`, OpenCode `.opencode/skills`.
  const skillDirsCleaned = [
    ...(hasAgent('codex')
      ? [join(options.directory, '.agents', 'skills')]
      : []),
    ...(hasAgent('opencode')
      ? [join(options.directory, '.opencode', 'skills')]
      : []),
  ].filter((dir) => removeCopiedSkills(tree, dir));

  addEntryToGitIgnore(
    tree,
    join(options.directory, '.gitignore'),
    '.nx/polygraph'
  );

  addEntryToGitIgnore(
    tree,
    join(options.directory, '.gitignore'),
    '.claude/worktrees'
  );

  addEntryToGitIgnore(
    tree,
    join(options.directory, '.gitignore'),
    '.claude/settings.local.json'
  );

  await formatChangedFiles(tree);

  // we use the check variable to determine if we should actually make changes or just report what would be changed
  return async (check: boolean = false) => {
    const messages: CLINoteMessageConfig[] = [];
    const errors: CLIErrorMessageConfig[] = [];
    if (skillDirsCleaned.length > 0 && !check) {
      messages.push({
        title: `Removed the Nx skills earlier versions copied into ${new Intl.ListFormat('en').format(skillDirsCleaned)}. The Nx plugins provide them now.`,
      });
    }
    if (addedAnalyticsDomain) {
      messages.push({
        title: `Allowed ${analyticsDomain} through Claude Code's sandbox network filter`,
        bodyLines: [
          `Nx sends analytics there because this workspace sets "analytics": true in nx.json.`,
          `Set it to false to opt out, then remove the domain from .claude/settings.json.`,
        ],
      });
    }
    const installContext: InstallContext = { check };
    for (const agent of ['claude', 'codex'] as const) {
      const agentPlugins = userPlugins[agent];
      if (hasAgent(agent) && agentPlugins?.length) {
        const results = await installAgentPluginsForUser(
          agent,
          agentPlugins,
          installContext
        );
        messages.push(...results.messages);
        errors.push(...results.errors);
      }
    }
    return {
      messages,
      errors,
    };
  };
}

/**
 * Deletes the Nx skills earlier versions copied into `skillsDir`, and returns
 * whether there were any.
 */
function removeCopiedSkills(tree: Tree, skillsDir: string): boolean {
  let removed = false;
  for (const skill of COPIED_NX_SKILLS) {
    const dir = join(skillsDir, skill);
    if (tree.exists(dir)) {
      tree.delete(dir);
      removed = true;
    }
  }
  return removed;
}

/**
 * Declares the marketplace of the Nx plugins. A workspace that already declares
 * it keeps its own source, except the `github` source with a `path` that
 * pre-release versions of Nx wrote, which Claude Code resolves to the legacy
 * plugin. The marketplace of the legacy plugin is removed only when it is
 * exactly what Nx used to write.
 */
function claudeMarketplaces(existing: Record<string, any> | undefined) {
  const marketplaces = { ...existing };
  const legacy = marketplaces[LEGACY_CLAUDE_MARKETPLACE];
  if (
    legacy &&
    isDeepStrictEqual(legacy, {
      source: { source: 'github', repo: AI_AGENTS_CONFIG_REPO },
    })
  ) {
    delete marketplaces[LEGACY_CLAUDE_MARKETPLACE];
  }
  if (
    isDeepStrictEqual(marketplaces[NX_PLUGINS_MARKETPLACE], {
      source: {
        source: 'github',
        repo: AI_AGENTS_CONFIG_REPO,
        path: 'plugins/.claude-plugin/marketplace.json',
      },
    })
  ) {
    delete marketplaces[NX_PLUGINS_MARKETPLACE];
  }
  marketplaces[NX_PLUGINS_MARKETPLACE] ??= {
    source: { source: 'url', url: CLAUDE_MARKETPLACE_URL },
  };
  return marketplaces;
}

/**
 * Enables the Nx plugins, keeping a plugin other than {@link NX_PLUGIN} the
 * workspace turned off. The legacy plugin is also named `nx`, so where it is
 * listed it is turned off; enabled together, the two would both load.
 */
function claudeEnabledPlugins(
  existing: Record<string, boolean> | undefined,
  plugins: string[]
): Record<string, boolean> {
  const enabledPlugins = { ...existing };
  for (const plugin of plugins) {
    if (plugin === NX_PLUGIN || enabledPlugins[plugin] !== false) {
      enabledPlugins[plugin] = true;
    }
  }
  if (LEGACY_CLAUDE_NX_PLUGIN in enabledPlugins) {
    enabledPlugins[LEGACY_CLAUDE_NX_PLUGIN] = false;
  }
  return enabledPlugins;
}

/**
 * The user's existing entries in their original order, plus any of `values`
 * they do not already have. A Set does the deduping, so re-running the
 * generator is a no-op rather than a growing list.
 */
function withEntries(
  existing: string[] | undefined,
  ...values: readonly string[]
): string[] {
  return [...new Set([...(existing ?? []), ...values])];
}

/**
 * Enables the Nx plugins in the Codex config.toml and declares the nx-mcp
 * server there. Codex starts plugin MCP servers outside the workspace; a
 * project server with the plugin's server name (`nx-mcp`) overrides it, so
 * the server runs in the workspace.
 *
 * A plugin other than {@link NX_PLUGIN} the workspace turned off stays off.
 * The file is rewritten only when one of these entries changes, and left
 * alone when it cannot be parsed, so the user's own config is not lost.
 * Returns the plugins the workspace enables.
 */
function writeCodexConfig(
  tree: Tree,
  codexTomlPath: string,
  nxVersion: string,
  plugins: string[]
): string[] {
  let config: Record<string, any> = {};
  const existingToml = tree.read(codexTomlPath, 'utf-8');
  if (existingToml !== null) {
    try {
      config = TOML.parse(existingToml) as Record<string, any>;
    } catch (e) {
      logger.warn(
        `Skipping Codex configuration: ${codexTomlPath} is not valid TOML (${
          (e as Error).message
        }).`
      );
      return plugins;
    }
  }
  let changed = existingToml === null;

  config.plugins ??= {};
  const enabled = plugins.filter(
    (plugin) =>
      plugin === NX_PLUGIN || config.plugins[plugin]?.enabled !== false
  );
  for (const plugin of enabled) {
    if (config.plugins[plugin]?.enabled !== true) {
      config.plugins[plugin] = { ...config.plugins[plugin], enabled: true };
      changed = true;
    }
  }

  const mcpArgs: string[] = major(nxVersion) >= 22 ? ['nx', 'mcp'] : ['nx-mcp'];
  const existingServer = config.mcp_servers?.['nx-mcp'];
  mcpArgs.push(...stripKnownMcpBaseArgs(existingServer?.args ?? []));
  const server = { ...existingServer, command: 'npx', args: mcpArgs };
  // smol-toml parses tables into null-prototype objects, which
  // isDeepStrictEqual never considers equal to a plain one.
  if (JSON.stringify(existingServer) !== JSON.stringify(server)) {
    config.mcp_servers ??= {};
    config.mcp_servers['nx-mcp'] = server;
    changed = true;
  }

  if (changed) {
    tree.write(codexTomlPath, TOML.stringify(config));
  }
  return enabled;
}

/**
 * Strip known MCP base command args (["nx", "mcp"] or ["nx-mcp"]) from an
 * args array, returning only the extra user-added args.
 */
function stripKnownMcpBaseArgs(args: string[]): string[] {
  const knownBasePatterns = [['nx', 'mcp'], ['nx-mcp']];

  for (const pattern of knownBasePatterns) {
    if (args.length < pattern.length) continue;
    const matches = pattern.every((baseArg, i) => {
      if (baseArg === 'nx-mcp') {
        return args[i] === 'nx-mcp' || args[i].startsWith('nx-mcp@');
      }
      return args[i] === baseArg;
    });
    if (matches) {
      return args.slice(pattern.length);
    }
  }

  return [];
}

export default setupAiAgentsGenerator;
