import { existsSync, readFileSync } from 'fs';
import { resolve } from 'path';
import { flushChanges, FsTree } from '../generators/tree';
import {
  canInstallNxConsoleForEditor,
  isAiAgent,
  isEditorInstalled,
  SupportedEditor,
} from '../native';
import { readJsonFile } from '../utils/fileutils';
import { isSandbox } from '../utils/is-sandbox';
import { output } from '../utils/output';
import {
  codexConfigTomlPath,
  hasNxMcpTomlServer,
  isCodexPluginEnabled,
  LEGACY_CLAUDE_NX_PLUGIN,
  NX_PLUGIN,
  opencodeMcpPath,
} from './constants';
import setupAiAgentsGenerator from './set-up-ai-agents/set-up-ai-agents';

// when adding new agents, be sure to also update the list in
// packages/create-nx-workspace/src/create-workspace-options.ts
export const supportedAgents = [
  'claude',
  'codex',
  'cursor',
  'opencode',
] as const;
export type Agent = (typeof supportedAgents)[number];
export const agentDisplayMap: Record<Agent, string> = {
  claude: 'Claude Code',
  codex: 'OpenAI Codex',
  cursor: 'Cursor',
  opencode: 'OpenCode',
};

/**
 * Agents earlier versions configured, which have no Nx plugin. They are still
 * accepted on the command line, but only produce a warning.
 */
export const removedAgents = ['copilot', 'gemini'] as const;
const removedAgentDisplayMap: Record<(typeof removedAgents)[number], string> = {
  copilot: 'GitHub Copilot',
  gemini: 'Gemini',
};

/**
 * Keeps the supported agents from a requested list, warning about agents Nx
 * no longer configures.
 */
export function filterSupportedAgents(agents: readonly string[]): Agent[] {
  const removed = removedAgents.filter((agent) => agents.includes(agent));
  if (removed.length > 0) {
    output.warn({
      title: `Nx no longer configures ${removed
        .map((agent) => removedAgentDisplayMap[agent])
        .join(' and ')}`,
      bodyLines: [
        'Nx configures agents through its agent plugins, which these agents do not support. Continuing with the other agents.',
      ],
    });
  }
  return agents.filter((agent): agent is Agent =>
    supportedAgents.includes(agent as Agent)
  );
}

export type AgentConfiguration = {
  name: Agent;
  displayName: string;
  /** Whether the workspace has the agent's Nx MCP server or plugin set up. */
  configured: boolean;
  /** The file that holds that setup, or null when Nx Console provides it. */
  configPath: string | null;
  outdated: boolean;
  disabled?: boolean;
};

export async function getAgentConfigurations(
  agentsToConsider: Agent[],
  workspaceRoot: string
): Promise<{
  nonConfiguredAgents: AgentConfiguration[];
  /** Always empty; kept for older Nx versions that load this module. */
  partiallyConfiguredAgents: AgentConfiguration[];
  fullyConfiguredAgents: AgentConfiguration[];
  disabledAgents: AgentConfiguration[];
}> {
  const nonConfiguredAgents: AgentConfiguration[] = [];
  const fullyConfiguredAgents: AgentConfiguration[] = [];
  const disabledAgents: AgentConfiguration[] = [];

  for (const agent of agentsToConsider) {
    const configuration = await getAgentConfiguration(agent, workspaceRoot);
    if (configuration.disabled) {
      disabledAgents.push(configuration);
    } else if (configuration.configured) {
      fullyConfiguredAgents.push(configuration);
    } else {
      nonConfiguredAgents.push(configuration);
    }
  }

  return {
    nonConfiguredAgents,
    partiallyConfiguredAgents: [],
    fullyConfiguredAgents,
    disabledAgents,
  };
}

async function getAgentConfiguration(
  agent: Agent,
  workspaceRoot: string
): Promise<AgentConfiguration> {
  let agentConfiguration: Omit<
    AgentConfiguration,
    'outdated' | 'name' | 'displayName'
  >;
  switch (agent) {
    case 'claude': {
      // The Nx plugin includes the MCP server. A workspace that only enables
      // the legacy plugin counts as configured; the generator then updates it.
      const claudeSettingsPath = resolve(
        workspaceRoot,
        '.claude',
        'settings.json'
      );
      let pluginConfigured: boolean;
      try {
        const enabledPlugins =
          readJsonFile(claudeSettingsPath)?.['enabledPlugins'];
        pluginConfigured =
          !!enabledPlugins?.[NX_PLUGIN] ||
          !!enabledPlugins?.[LEGACY_CLAUDE_NX_PLUGIN];
      } catch {
        pluginConfigured = false;
      }
      agentConfiguration = {
        configured: pluginConfigured,
        configPath: claudeSettingsPath,
      };
      break;
    }
    case 'cursor': {
      const hasInstalledCursor = await isEditorInstalled(
        SupportedEditor.Cursor
      );
      const hasInstalledNxConsole = !(await canInstallNxConsoleForEditor(
        SupportedEditor.Cursor
      ));

      agentConfiguration = {
        configured: hasInstalledCursor ? hasInstalledNxConsole : false,
        configPath: null,
        disabled: !hasInstalledCursor,
      };
      break;
    }
    case 'codex': {
      // A workspace with only the nx-mcp server that earlier versions wrote
      // counts as configured; the generator then enables the plugin.
      const configPath = codexConfigTomlPath(workspaceRoot);
      let configured = false;
      if (existsSync(configPath)) {
        const tomlContents = readFileSync(configPath, 'utf-8');
        configured =
          isCodexPluginEnabled(tomlContents, NX_PLUGIN) ||
          hasNxMcpTomlServer(tomlContents);
      }

      agentConfiguration = {
        configured,
        configPath,
      };
      break;
    }
    case 'opencode': {
      const mcpPath = opencodeMcpPath(workspaceRoot);
      let mcpConfigured: boolean;
      try {
        const mcpContents = readJsonFile(mcpPath);
        // OpenCode uses 'mcp' property, not 'mcpServers'
        mcpConfigured = !!mcpContents?.['mcp']?.['nx-mcp'];
      } catch {
        mcpConfigured = false;
      }

      agentConfiguration = {
        configured: mcpConfigured,
        configPath: mcpPath,
      };
      break;
    }
  }

  return {
    ...agentConfiguration,
    outdated:
      agentConfiguration.configured &&
      (await agentWouldChangeWithGenerator(agent, workspaceRoot)),
    name: agent,
    displayName: agentDisplayMap[agent],
  };
}

async function agentWouldChangeWithGenerator(
  agent: Agent,
  workspaceRoot: string
): Promise<boolean> {
  const tree = new FsTree(workspaceRoot, false);
  const callback = await setupAiAgentsGenerator(
    tree,
    {
      directory: '.',
      agents: [agent],
    },
    true
  );
  const modificationResults = await callback(true);
  return (
    tree.listChanges().length > 0 || modificationResults.messages.length > 0
  );
}

export async function configureAgents(
  agents: Agent[],
  workspaceRoot: string,
  useLatest?: boolean
): Promise<void> {
  const tree = new FsTree(workspaceRoot, false);
  const callback = await setupAiAgentsGenerator(
    tree,
    {
      directory: '.',
      agents,
    },
    !useLatest
  );

  // changes that are out of scope for the generator itself because they do more than modify the tree
  flushChanges(workspaceRoot, tree.listChanges());

  const modificationResults = await callback();

  modificationResults.messages.forEach((message) => output.log(message));
  modificationResults.errors.forEach((error) => output.error(error));
}

/**
 * Explains a permission error thrown while writing agent configuration files.
 *
 * The errno alone does not identify the cause. Agent harnesses (e.g. Claude
 * Code) deny writes to their own settings files from sandboxed shell commands,
 * so `nx configure-ai-agents` run through an agent's bash tool fails with EPERM
 * where the same command succeeds in a terminal — but a root-owned
 * `.claude/settings.json` left by an earlier `sudo nx`, or a read-only
 * checkout, produces the same errno with an unrelated remedy. The sandbox
 * explanation is therefore only offered where a sandbox or an agent is
 * actually detected, and the underlying message is kept either way.
 */
export function agentConfigWriteBlockedLines(error: unknown): string[] {
  const err = error as NodeJS.ErrnoException | undefined;
  const target = err?.path ?? 'an agent configuration file';
  return [
    `Writing ${target} failed: ${err?.message ?? 'permission denied'}`,
    ...(isSandbox() || isAiAgent()
      ? [
          "Agent sandboxes protect their own settings files from writes made by sandboxed shell commands, so this command cannot finish when run through an agent's bash tool.",
          'To complete the AI agent setup, run `nx configure-ai-agents` from a regular terminal and relaunch the agent harness.',
        ]
      : [
          'Check the ownership and mode of that path: an earlier `sudo nx` run or a read-only checkout produces this.',
        ]),
  ];
}
