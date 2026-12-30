import { pathToFileURL } from 'node:url';
import { serverLogger } from '../logger';
import { workspaceRoot } from '../../utils/workspace-root';
import { getLatestNxTmpPath } from './latest-nx';
import { readNxJson } from '../../config/nx-json';
import { isConfigureAiAgentsEnabled } from '../../ai/is-configure-ai-agents-enabled';
import type { HandlerResult } from './handler-result';
import type {
  ConfigureAiAgentsStatusResponse,
  DaemonResponseOf,
  ResetConfigureAiAgentsStatusResponse,
} from '../message-types/messages';

const emptyStatus: ConfigureAiAgentsStatusResponse = {
  fullyConfiguredAgents: [],
  outdatedAgents: [],
  partiallyConfiguredAgents: [],
  nonConfiguredAgents: [],
};

let cachedStatus: ConfigureAiAgentsStatusResponse | null = null;
let isComputing = false;
let computationEpoch = 0;

const log = (...messageParts: unknown[]) => {
  serverLogger.log('[AI-AGENTS]:', ...messageParts);
};

export async function handleGetConfigureAiAgentsStatus(): Promise<
  HandlerResult<DaemonResponseOf<'GET_CONFIGURE_AI_AGENTS_STATUS'>>
> {
  if (!isConfigureAiAgentsEnabledSafe()) {
    log('Skipping agent configuration status (disabled by config or env)');
    return {
      response: { ...emptyStatus },
      description: 'handleGetConfigureAiAgentsStatus',
    };
  }

  if (cachedStatus !== null) {
    log('Returning cached agent configuration status');
    return {
      response: cachedStatus,
      description: 'handleGetConfigureAiAgentsStatus',
    };
  }

  if (!isComputing) {
    isComputing = true;
    const currentEpoch = computationEpoch;
    log('Starting agent configuration status computation');
    computeAgentStatuses()
      .then((result) => {
        if (currentEpoch !== computationEpoch) {
          log(
            'Discarding stale agent configuration status computation (generation mismatch)'
          );
          isComputing = false;
          return;
        }
        cachedStatus = result;
        isComputing = false;
        log(
          'Agent configuration status computation completed:',
          `${result.fullyConfiguredAgents.length} fully configured,`,
          `${result.outdatedAgents.length} outdated,`,
          `${result.partiallyConfiguredAgents.length} partially configured,`,
          `${result.nonConfiguredAgents.length} non-configured`
        );
      })
      .catch((e) => {
        if (currentEpoch !== computationEpoch) {
          log(
            'Discarding stale agent configuration status error (generation mismatch)'
          );
          isComputing = false;
          return;
        }
        log(`Error computing agent configuration status: ${e.message}`);
        cachedStatus = { ...emptyStatus };
        isComputing = false;
      });
  }

  return {
    response: { ...emptyStatus },
    description: 'handleGetConfigureAiAgentsStatus',
  };
}

export async function handleResetConfigureAiAgentsStatus(): Promise<
  HandlerResult<ResetConfigureAiAgentsStatusResponse>
> {
  log(
    'Resetting cached agent configuration status.',
    `Previous state: cachedStatus=${cachedStatus === null ? 'null' : 'set'},`,
    `isComputing=${isComputing}.`,
    'Next GET will recompute.'
  );
  cachedStatus = null;
  isComputing = false;
  computationEpoch++;
  return {
    response: { success: true },
    description: 'handleResetConfigureAiAgentsStatus',
  };
}

function isConfigureAiAgentsEnabledSafe(): boolean {
  try {
    return isConfigureAiAgentsEnabled(readNxJson(workspaceRoot));
  } catch {
    // If nx.json can't be read for any reason, defer to env var only.
    return isConfigureAiAgentsEnabled(null);
  }
}

async function computeAgentStatuses(): Promise<ConfigureAiAgentsStatusResponse> {
  try {
    let modulePath: string;
    if (process.env.NX_USE_LOCAL === 'true') {
      log('Using local implementation (NX_USE_LOCAL=true)');
      modulePath = require.resolve('nx/src/ai/utils.js');
    } else {
      const tmpPath = await getLatestNxTmpPath();
      modulePath = require.resolve('nx/src/ai/utils.js', {
        paths: [tmpPath],
      });
    }

    const { getAgentConfigurations, supportedAgents } = await import(
      pathToFileURL(modulePath).href
    );

    const {
      fullyConfiguredAgents,
      partiallyConfiguredAgents,
      nonConfiguredAgents,
    } = await getAgentConfigurations([...supportedAgents], workspaceRoot);

    const toStatusInfo = (agent: { name: string; displayName: string }) => ({
      name: agent.name,
      displayName: agent.displayName,
    });

    return {
      fullyConfiguredAgents: fullyConfiguredAgents.map(toStatusInfo),
      outdatedAgents: fullyConfiguredAgents
        .filter((agent: { outdated: boolean }) => agent.outdated)
        .map(toStatusInfo),
      partiallyConfiguredAgents: partiallyConfiguredAgents.map(toStatusInfo),
      nonConfiguredAgents: nonConfiguredAgents.map(toStatusInfo),
    };
  } catch (error) {
    log(
      'Failed to compute agent configuration status from latest Nx. Error:',
      error instanceof Error ? error.message : String(error)
    );
    return { ...emptyStatus };
  }
}
