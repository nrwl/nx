import { join } from 'path';
import TOML from 'smol-toml';
import { NX_TMP_DIR_POSIX } from '../utils/nx-tmp-dir';

export function claudeMcpJsonPath(root: string): string {
  return join(root, '.mcp.json');
}

/**
 * The workspace files OpenCode 2 reads its project config from, in the order
 * Nx picks the one to update. Earlier versions of Nx wrote `opencode.json`.
 */
export const OPENCODE_CONFIG_FILES = [
  'opencode.jsonc',
  'opencode.json',
  '.opencode/opencode.jsonc',
  '.opencode/opencode.json',
] as const;

export function codexConfigTomlPath(root: string): string {
  return join(root, '.codex', 'config.toml');
}

/**
 * Hostname Nx analytics events are sent to (GA4 Measurement Protocol).
 * Must stay in sync with GA_ENDPOINT in packages/nx/src/native/telemetry/constants.rs.
 */
export const analyticsDomain = 'www.google-analytics.com';

export const nxMcpTomlHeader = `[mcp_servers."nx-mcp"]`;

/**
 * Whether a Codex config.toml already declares the nx-mcp server. TOML allows
 * the table key quoted or bare, so the contents are parsed rather than matched
 * against {@link nxMcpTomlHeader}. Unparseable contents fall back to that match.
 */
export function hasNxMcpTomlServer(tomlContents: string): boolean {
  try {
    const config = TOML.parse(tomlContents) as {
      mcp_servers?: Record<string, unknown>;
    };
    return !!config.mcp_servers?.['nx-mcp'];
  } catch {
    return tomlContents.includes(nxMcpTomlHeader);
  }
}

/** Whether a Codex config.toml enables the given plugin. */
export function isCodexPluginEnabled(
  tomlContents: string,
  plugin: string
): boolean {
  try {
    const config = TOML.parse(tomlContents) as {
      plugins?: Record<string, { enabled?: unknown }>;
    };
    return config.plugins?.[plugin]?.enabled === true;
  } catch {
    return false;
  }
}

/**
 * The Nx runtime roots as they belong in a *committed* sandbox allowlist.
 *
 * `~/.nx` is the literal tilde rather than an expanded `NX_HOME_TMP_DIR`: the
 * sandbox expands it per user, which is the property that makes the entry worth
 * committing at all. An absolute home would pin the file to whoever ran the
 * generator.
 *
 * Both are listed because socket resolution walks a chain — `/tmp/.nx` first,
 * `~/.nx` when a peer already owns the shared container. Allowing only the first
 * leaves every user on a machine where someone else got there first silently
 * uncovered. Windows resolves `NX_TMP_DIR` to a machine-specific `%TMP%` and has
 * no sandbox to configure, so the POSIX root is the one that belongs here.
 */
export const NX_ALLOWLIST_ROOTS = [NX_TMP_DIR_POSIX, '~/.nx'] as const;

/** The repository that holds the Nx agent plugins and their marketplaces. */
export const AI_AGENTS_CONFIG_REPO = 'nrwl/nx-ai-agents-config';

/** The marketplace that lists the Nx agent plugins, for Claude Code and Codex. */
export const NX_PLUGINS_MARKETPLACE = 'nx-plugins';

/** Where Claude Code finds the marketplace inside {@link AI_AGENTS_CONFIG_REPO}. */
export const CLAUDE_MARKETPLACE_PATH =
  'plugins/.claude-plugin/marketplace.json';

/**
 * The same marketplace by URL. `claude plugin marketplace add` cannot take a
 * path inside a repository, so the user-level install adds it this way.
 */
export const CLAUDE_MARKETPLACE_URL = `https://raw.githubusercontent.com/${AI_AGENTS_CONFIG_REPO}/main/${CLAUDE_MARKETPLACE_PATH}`;

export const NX_PLUGIN = `nx@${NX_PLUGINS_MARKETPLACE}`;
export const NX_CLOUD_PLUGIN = `nx-cloud@${NX_PLUGINS_MARKETPLACE}`;

/**
 * The Claude Code plugin earlier versions of `nx configure-ai-agents` enabled.
 * It is also named `nx`, so it must be off wherever {@link NX_PLUGIN} is on.
 */
export const LEGACY_CLAUDE_MARKETPLACE = 'nx-claude-plugins';
export const LEGACY_CLAUDE_NX_PLUGIN = `nx@${LEGACY_CLAUDE_MARKETPLACE}`;

/**
 * The skills earlier versions of `nx configure-ai-agents` copied into
 * `.agents/skills` and `.opencode/skills`. Agents prefer those copies over the
 * skills of the same name in the Nx plugins.
 */
export const COPIED_NX_SKILLS = [
  'ci-monitor',
  'ci-optimization',
  'link-workspace-packages',
  'monitor-ci',
  'nx-cloud-api',
  'nx-cloud-cache-investigator',
  'nx-cloud-ci-failure-review',
  'nx-generate',
  'nx-import',
  'nx-plugins',
  'nx-run-tasks',
  'nx-workspace',
] as const;

/**
 * The OpenCode 2 package spec of an Nx plugin: a directory of
 * {@link AI_AGENTS_CONFIG_REPO}, following its `main` branch.
 */
export function opencodePluginSpec(plugin: string): string {
  return `github:${AI_AGENTS_CONFIG_REPO}#main::path:plugins/${pluginName(
    plugin
  )}`;
}

/**
 * Whether an OpenCode `plugins` entry loads the given Nx plugin, from any
 * branch or commit of {@link AI_AGENTS_CONFIG_REPO}.
 */
export function isOpencodeNxPluginEntry(
  entry: unknown,
  plugin: string
): boolean {
  const spec =
    typeof entry === 'string'
      ? entry
      : (entry as { package?: unknown } | null)?.package;
  if (typeof spec !== 'string') {
    return false;
  }
  const match = /^github:([^#:]+)(?:#[^:]*)?::path:(.+?)\/?$/.exec(spec);
  return (
    match?.[1] === AI_AGENTS_CONFIG_REPO &&
    match[2] === `plugins/${pluginName(plugin)}`
  );
}

function pluginName(plugin: string): string {
  return plugin.split('@')[0];
}
