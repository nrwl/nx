import { existsSync, lstatSync, readdirSync, readFileSync } from 'fs';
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
  canInstallNxConsoleForEditor,
  installNxConsoleForEditor,
  isEditorInstalled,
  SupportedEditor,
} from '../../native';
import {
  CLIErrorMessageConfig,
  CLINoteMessageConfig,
} from '../../utils/output';
import { installPackageToTmp } from '../../utils/package-json';
import { detectPackageManager } from '../../utils/package-manager';
import { addEntryToGitIgnore } from '../../utils/ignore';
import { resolveVersionWithProvenance } from '../../utils/provenance';
import { workspaceRoot } from '../../utils/workspace-root';
import { getInstalledNxVersion } from '../../utils/installed-nx-version';
import {
  AI_AGENTS_CONFIG_REPO,
  analyticsDomain,
  CLAUDE_MARKETPLACE_PATH,
  claudeMcpJsonPath,
  LEGACY_CLAUDE_MARKETPLACE,
  LEGACY_CLAUDE_NX_PLUGIN,
  NX_ALLOWLIST_ROOTS,
  NX_CLOUD_PLUGIN,
  NX_PLUGIN,
  NX_PLUGINS_MARKETPLACE,
  opencodeMcpPath,
} from '../constants';
import { getAiConfigRepoPath } from '../clone-ai-config-repo';
import { logger } from '../../utils/logger';
import { DirectoryRefusedError } from '../../utils/owned-private-dir';
import { Agent, supportedAgents } from '../utils';
import {
  installAgentPluginsForUser,
  InstallContext,
} from './install-agent-plugins';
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

    let modulePath = join(
      tempDir,
      'node_modules',
      'nx',
      'src/ai/set-up-ai-agents/set-up-ai-agents.js'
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
    // may still pass agents it no longer configures, such as copilot or gemini.
    agents: (options.agents ?? [...supportedAgents]).filter((a) =>
      supportedAgents.includes(a)
    ),
  };
}

function copyFilesVerbatim(tree: Tree, srcDir: string, destDir: string) {
  for (const entry of readdirSync(srcDir)) {
    const srcPath = join(srcDir, entry);
    const destPath = join(destDir, entry);
    const stats = lstatSync(srcPath);
    if (stats.isDirectory()) {
      copyFilesVerbatim(tree, srcPath, destPath);
    } else if (stats.isFile()) {
      tree.write(destPath, readFileSync(srcPath));
    }
  }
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
    updateJson(tree, claudeSettingsPath, (json) => ({
      ...json,
      extraKnownMarketplaces: claudeMarketplaces(json.extraKnownMarketplaces),
      enabledPlugins: claudeEnabledPlugins(json.enabledPlugins, plugins),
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
    }));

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

  if (hasAgent('opencode')) {
    const opencodeMcpJsonPath = opencodeMcpPath(options.directory);
    if (!tree.exists(opencodeMcpJsonPath)) {
      writeJson(tree, opencodeMcpJsonPath, {});
    }
    updateJson(tree, opencodeMcpJsonPath, (json) =>
      opencodeMcpConfigUpdater(json, nxVersion)
    );
  }

  // Agents without a plugin get the plugins' skills copied into the workspace
  const needsAiConfigRepo = hasAgent('opencode') || hasAgent('cursor');
  let aiConfigRepoPath: string | undefined;
  if (needsAiConfigRepo) {
    try {
      aiConfigRepoPath = getAiConfigRepoPath();
    } catch (e) {
      // Individual consumers handle a missing repo; a refused cache dir is the
      // one failure the user can fix, so say why skills were skipped.
      if (e instanceof DirectoryRefusedError) {
        logger.warn(`Skipping Nx skills for AI agents: ${e.message}`);
      }
    }
  }

  if (hasAgent('codex')) {
    const codexTomlPath = join(options.directory, '.codex', 'config.toml');
    writeCodexConfig(tree, codexTomlPath, nxVersion, plugins);
  }

  if (aiConfigRepoPath) {
    const skillSources = plugins
      .map((plugin) =>
        join(aiConfigRepoPath, 'plugins', plugin.split('@')[0], 'skills')
      )
      .filter((dir) => existsSync(dir));
    const skillDestinations = [
      ...(hasAgent('cursor') ? [join('.agents', 'skills')] : []),
      ...(hasAgent('opencode') ? [join('.opencode', 'skills')] : []),
    ];
    for (const dest of skillDestinations) {
      for (const src of skillSources) {
        copyFilesVerbatim(tree, src, join(options.directory, dest));
      }
    }
  }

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
    if (addedAnalyticsDomain) {
      messages.push({
        title: `Allowed ${analyticsDomain} through Claude Code's sandbox network filter`,
        bodyLines: [
          `Nx sends analytics there because this workspace sets "analytics": true in nx.json.`,
          `Set it to false to opt out, then remove the domain from .claude/settings.json.`,
        ],
      });
    }
    if (hasAgent('cursor')) {
      try {
        if (
          (await isEditorInstalled(SupportedEditor.Cursor)) &&
          (await canInstallNxConsoleForEditor(SupportedEditor.Cursor))
        ) {
          if (!check) {
            await installNxConsoleForEditor(SupportedEditor.Cursor);
          }
          messages.push({
            title: `Installed Nx Console for Cursor`,
          });
        }
      } catch (e) {
        errors.push({
          title: `Failed to install Nx Console for Cursor. Please install it manually.`,
          bodyLines: [(e as Error).message],
        });
      }
    }
    const installContext: InstallContext = { check };
    for (const agent of ['claude', 'codex'] as const) {
      if (hasAgent(agent)) {
        const results = await installAgentPluginsForUser(
          agent,
          plugins,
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
 * Declares the marketplace of the Nx plugins. A workspace that already declares
 * it keeps its own source (e.g. the raw-URL form). The marketplace of the
 * legacy plugin is removed only when it is exactly what Nx used to write.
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
  marketplaces[NX_PLUGINS_MARKETPLACE] ??= {
    source: {
      source: 'github',
      repo: AI_AGENTS_CONFIG_REPO,
      path: CLAUDE_MARKETPLACE_PATH,
    },
  };
  return marketplaces;
}

/**
 * Enables the Nx plugins. The legacy plugin is also named `nx`, so where it is
 * listed it is turned off; enabled together, the two would both load.
 */
function claudeEnabledPlugins(
  existing: Record<string, boolean> | undefined,
  plugins: string[]
) {
  const enabledPlugins = { ...existing };
  for (const plugin of plugins) {
    enabledPlugins[plugin] = true;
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
 * The file is rewritten only when one of these entries changes, and left
 * alone when it cannot be parsed, so the user's own config is not lost.
 */
function writeCodexConfig(
  tree: Tree,
  codexTomlPath: string,
  nxVersion: string,
  plugins: string[]
): void {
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
      return;
    }
  }
  let changed = !tree.exists(codexTomlPath);

  config.plugins ??= {};
  for (const plugin of plugins) {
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

/**
 * Extract user-added extra args/flags from an existing MCP config args array
 * by stripping the known base command prefix.
 *
 * Known base patterns (matched in order, first wins):
 *   ['nx', 'mcp']  or  ['nx-mcp'] (possibly with @version suffix like nx-mcp@latest)
 *   For opencode the caller prepends 'npx' to these patterns.
 */
function getExtraMcpArgs(
  existingArgs: string[] | undefined,
  knownBasePatterns: string[][]
): string[] {
  if (!Array.isArray(existingArgs) || existingArgs.length === 0) return [];

  for (const pattern of knownBasePatterns) {
    if (existingArgs.length < pattern.length) continue;

    const matches = pattern.every((baseArg, i) => {
      if (baseArg === 'nx-mcp') {
        // Also match versioned variants like nx-mcp@latest
        return (
          existingArgs[i] === 'nx-mcp' || existingArgs[i].startsWith('nx-mcp@')
        );
      }
      return existingArgs[i] === baseArg;
    });

    if (matches) {
      return existingArgs.slice(pattern.length);
    }
  }

  return [];
}

function opencodeMcpConfigUpdater(existing: any, nxVersion: string): any {
  const majorVersion = major(nxVersion);
  const mcpCommand =
    majorVersion >= 22 ? ['npx', 'nx', 'mcp'] : ['npx', 'nx-mcp'];

  // Preserve any extra args (e.g. --experimental-polygraph, --transport http) from existing config
  const extraArgs = getExtraMcpArgs(existing.mcp?.['nx-mcp']?.command, [
    ['npx', 'nx', 'mcp'],
    ['npx', 'nx-mcp'],
  ]);
  mcpCommand.push(...extraArgs);

  if (existing.mcp) {
    existing.mcp['nx-mcp'] = {
      type: 'local',
      command: mcpCommand,
      enabled: true,
    };
  } else {
    existing.mcp = {
      'nx-mcp': {
        type: 'local',
        command: mcpCommand,
        enabled: true,
      },
    };
  }
  return existing;
}

export default setupAiAgentsGenerator;
