import {
  codexConfigTomlPath,
  hasNxMcpTomlServer,
  isCodexPluginEnabled,
  LEGACY_CLAUDE_NX_PLUGIN,
  NX_PLUGIN,
  opencodeMcpPath,
} from '../../ai/constants';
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

  const withUserInstall = agents.filter(
    (agent) => agent === 'claude' || agent === 'codex'
  );
  return {
    nextSteps:
      withUserInstall.length > 0
        ? [
            'Run `nx configure-ai-agents` to install the Nx plugins for your user. The workspace config only enables them.',
          ]
        : [],
    skipAgentic: true,
  };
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

  // Cursor's own setup is Nx Console; this subagent is the file Nx copied
  // for it alongside the skills.
  if (tree.exists('.cursor/agents/ci-monitor-subagent.md')) {
    agents.push('cursor');
  }

  if (readJsonOrUndefined(tree, opencodeMcpPath('.'))?.mcp?.['nx-mcp']) {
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
