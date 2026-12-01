import {
  codexConfigTomlPath,
  hasNxMcpTomlServer,
  isCodexPluginEnabled,
  LEGACY_CLAUDE_NX_PLUGIN,
  NX_PLUGIN,
  OPENCODE_CONFIG_FILES,
} from '../../ai/constants';
import { hasOpencodeNxPlugin } from '../../ai/set-up-ai-agents/opencode-config';
import { setupAiAgentsGeneratorImpl } from '../../ai/set-up-ai-agents/set-up-ai-agents';
import type { Agent } from '../../ai/utils';
import { Tree } from '../../generators/tree';
import { readJson } from '../../generators/utils/json';

export default async function updateAiAgentsToPlugins(tree: Tree) {
  const agents = configuredAgents(tree);
  if (agents.length === 0) {
    return { skipAgentic: true };
  }

  // Only the workspace files: the returned callback installs the plugins for
  // the user running it, which a migration must not do.
  await setupAiAgentsGeneratorImpl(tree, {
    directory: '.',
    packageVersion: 'latest',
    agents,
  });

  const nextSteps: string[] = [];
  if (agents.includes('claude') || agents.includes('codex')) {
    nextSteps.push(
      'Run `nx configure-ai-agents` to install the Nx plugins for your user in Claude Code and Codex. The workspace config only enables them.'
    );
  }
  if (agents.includes('opencode')) {
    nextSteps.push(
      'OpenCode now loads the Nx plugins from the workspace config, which needs OpenCode 2.'
    );
    if (tree.exists('.opencode/skills')) {
      nextSteps.push(
        'Delete the Nx skills earlier versions copied into .opencode/skills, such as nx-workspace. OpenCode uses them in place of the up-to-date skills from the plugin.'
      );
    }
  }
  return { nextSteps, skipAgentic: true };
}

/** The agents earlier versions of `nx configure-ai-agents` set up here. */
function configuredAgents(tree: Tree): Agent[] {
  const agents: Agent[] = [];

  const enabledPlugins = readJsonOrUndefined(
    tree,
    '.claude/settings.json'
  )?.enabledPlugins;
  if (
    enabledPlugins?.[LEGACY_CLAUDE_NX_PLUGIN] ||
    enabledPlugins?.[NX_PLUGIN]
  ) {
    agents.push('claude');
  }

  const codexConfig = codexConfigTomlPath('.');
  if (tree.exists(codexConfig)) {
    const contents = tree.read(codexConfig, 'utf-8');
    if (
      isCodexPluginEnabled(contents, NX_PLUGIN) ||
      hasNxMcpTomlServer(contents)
    ) {
      agents.push('codex');
    }
  }

  if (
    OPENCODE_CONFIG_FILES.some((file) => {
      const config = readJsonOrUndefined(tree, file);
      return hasOpencodeNxPlugin(config, NX_PLUGIN) || config?.mcp?.['nx-mcp'];
    })
  ) {
    agents.push('opencode');
  }

  return agents;
}

function readJsonOrUndefined(tree: Tree, path: string): any {
  if (!tree.exists(path)) {
    return undefined;
  }
  try {
    return readJson(tree, path);
  } catch {
    return undefined;
  }
}
