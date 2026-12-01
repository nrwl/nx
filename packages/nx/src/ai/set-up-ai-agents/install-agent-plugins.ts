import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { isAiAgent } from '../../native';
import { isCI } from '../../utils/is-ci';
import { isSandbox } from '../../utils/is-sandbox';
import type {
  CLIErrorMessageConfig,
  CLINoteMessageConfig,
} from '../../utils/output';
import {
  AI_AGENTS_CONFIG_REPO,
  CLAUDE_MARKETPLACE_URL,
  NX_PLUGINS_MARKETPLACE,
} from '../constants';

/** The agents whose own CLI can install the Nx plugins for the user. */
export type PluginCliAgent = 'claude' | 'codex';

const displayNames: Record<PluginCliAgent, string> = {
  claude: 'Claude Code',
  codex: 'OpenAI Codex',
};

/** How an agent's CLI answered; undefined when it is not on the PATH. */
export type CliResult = { code: number | null; stdout: string; stderr: string };
export type RunAgentCli = (
  agent: PluginCliAgent,
  args: string[]
) => Promise<CliResult | undefined>;

export type InstallContext = {
  /** Only report what is missing, change nothing. */
  check: boolean;
  runCli?: RunAgentCli;
  isCI?: () => boolean;
  /** Whether this runs inside an agent or its sandbox rather than a terminal. */
  isAgentShell?: () => boolean;
};

export type InstallResults = {
  messages: CLINoteMessageConfig[];
  errors: CLIErrorMessageConfig[];
};

type AgentCli = {
  installedPlugins(stdout: string): string[];
  marketplaces(stdout: string): string[];
  addMarketplace: string[];
  install(plugin: string): string[];
};

const agentClis: Record<PluginCliAgent, AgentCli> = {
  claude: {
    // A project-scope install covers one checkout only.
    installedPlugins: (stdout) =>
      asArray(JSON.parse(stdout))
        .filter((p) => p?.scope === 'user' && p?.enabled !== false)
        .map((p) => p?.id),
    marketplaces: (stdout) => asArray(JSON.parse(stdout)).map((m) => m?.name),
    addMarketplace: ['plugin', 'marketplace', 'add', CLAUDE_MARKETPLACE_URL],
    install: (plugin) => ['plugin', 'install', plugin, '--scope', 'user'],
  },
  codex: {
    installedPlugins: (stdout) =>
      asArray(JSON.parse(stdout)?.installed)
        .filter((p) => p?.installed !== false && p?.enabled !== false)
        .map((p) => p?.pluginId),
    marketplaces: (stdout) =>
      asArray(JSON.parse(stdout)?.marketplaces).map((m) => m?.name),
    addMarketplace: ['plugin', 'marketplace', 'add', AI_AGENTS_CONFIG_REPO],
    install: (plugin) => ['plugin', 'add', plugin],
  },
};

class CliStepError extends Error {}
class AgentNotFound extends Error {}

/**
 * Installs the Nx plugins for the user through the agent's own CLI, adding the
 * marketplace first when the agent lacks it. The workspace config only enables
 * the plugins: Claude Code does not install a plugin a project enables, and
 * Codex ignores marketplaces a project declares.
 *
 * Does nothing in CI or when the agent's CLI is not on the PATH. In check mode
 * it only reports what is missing. The CLIs ask nothing, so it also installs
 * without a TTY, e.g. when an agent runs `nx configure-ai-agents` itself.
 * Failures become error messages with the commands to run by hand; it never
 * throws.
 */
export async function installAgentPluginsForUser(
  agent: PluginCliAgent,
  plugins: string[],
  context: InstallContext
): Promise<InstallResults> {
  const results: InstallResults = { messages: [], errors: [] };
  if ((context.isCI ?? isCI)()) {
    return results;
  }
  const runCli = context.runCli ?? runAgentCli;
  const cli = agentClis[agent];
  const displayName = displayNames[agent];

  const step = async (args: string[]): Promise<string> => {
    const result = await runCli(agent, args);
    if (!result) {
      throw new AgentNotFound();
    }
    if (result.code !== 0) {
      const said = (result.stderr.trim() || result.stdout.trim())
        .split('\n')
        .pop();
      throw new CliStepError(
        `\`${agent} ${args.join(' ')}\` ${
          result.code === null ? 'timed out' : `exited with ${result.code}`
        }${said ? `: ${said}` : ''}`
      );
    }
    return result.stdout;
  };
  const parsed = <T>(stdout: string, parse: (s: string) => T): T => {
    try {
      return parse(stdout);
    } catch {
      throw new CliStepError(
        `\`${agent}\` did not list its plugins as JSON; it may be too old to install plugins`
      );
    }
  };

  try {
    const installed = parsed(
      await step(['plugin', 'list', '--json']),
      cli.installedPlugins
    );
    const missing = plugins.filter((p) => !installed.includes(p));
    if (missing.length === 0) {
      return results;
    }

    if (context.check) {
      results.messages.push({
        title: `${missing.join(' and ')} not installed for ${displayName}`,
        bodyLines: ['Run `nx configure-ai-agents` to install it.'],
      });
      return results;
    }

    const marketplaces = parsed(
      await step(['plugin', 'marketplace', 'list', '--json']),
      cli.marketplaces
    );
    const steps = [
      ...(marketplaces.includes(NX_PLUGINS_MARKETPLACE)
        ? []
        : [cli.addMarketplace]),
      ...missing.map((p) => cli.install(p)),
    ];
    for (const args of steps) {
      await step(args);
    }
    results.messages.push({
      title: `Installed ${missing.join(
        ' and '
      )} for ${displayName} for your user`,
    });
  } catch (e) {
    if (e instanceof AgentNotFound) {
      return results;
    }
    // An agent's sandbox can block writes to the agent's own config dir, so
    // the same commands may only work outside it.
    const inAgentShell = (context.isAgentShell ?? isAgentShell)();
    results.errors.push({
      title: `Failed to install the Nx plugins for ${displayName}. Please install them manually.`,
      bodyLines: [
        (e as Error).message,
        inAgentShell
          ? `Run these from a regular terminal, outside ${displayName} or any other agent:`
          : 'Run:',
        ...[cli.addMarketplace, ...plugins.map((p) => cli.install(p))].map(
          (args) => `  ${agent} ${args.join(' ')}`
        ),
      ],
    });
  }
  return results;
}

function asArray(value: unknown): any[] {
  return Array.isArray(value) ? value : [];
}

function isAgentShell(): boolean {
  return isSandbox() || isAiAgent();
}

// Adding the marketplace and installing a plugin each clone from GitHub.
const CLI_TIMEOUT_MS = 120_000;

function runAgentCli(
  agent: PluginCliAgent,
  args: string[]
): Promise<CliResult | undefined> {
  return new Promise((resolve, reject) => {
    // Through cmd.exe, a missing CLI is an exit code, not ENOENT.
    if (process.platform === 'win32' && !isOnWindowsPath(agent)) {
      return resolve(undefined);
    }
    execFile(
      agent,
      args,
      {
        timeout: CLI_TIMEOUT_MS,
        maxBuffer: 16 * 1024 * 1024,
        // Windows installs the agents' CLIs as .cmd shims.
        shell: process.platform === 'win32',
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (!error) {
          return resolve({ code: 0, stdout, stderr });
        }
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          return resolve(undefined);
        }
        if (typeof error.code === 'number' || error.killed) {
          return resolve({
            code: error.killed ? null : (error.code as number),
            stdout,
            stderr,
          });
        }
        reject(error);
      }
    );
  });
}

/** Whether cmd.exe finds the command on the PATH with one of PATHEXT's extensions. */
export function isOnWindowsPath(command: string): boolean {
  const extensions = (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD')
    .split(';')
    .filter(Boolean);
  return (process.env.PATH || '')
    .split(delimiter)
    .some(
      (dir) =>
        dir && extensions.some((ext) => existsSync(join(dir, command + ext)))
    );
}
