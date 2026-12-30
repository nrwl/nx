import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import TOML from 'smol-toml';
import { isAiAgent } from '../../native-bindings';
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

/** The npm packages of the agents' CLIs, for running them through npx. */
const npmPackages: Record<PluginCliAgent, string> = {
  claude: '@anthropic-ai/claude-code@latest',
  codex: '@openai/codex@latest',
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
  /** Runs the agent's CLI through npx; undefined when npx is missing. */
  runNpx?: RunAgentCli;
  /** Whether the agent's config dir for the user exists. */
  hasUserConfigDir?: (agent: PluginCliAgent) => boolean;
  /**
   * Which of `plugins` the agent's config dir records as installed for the
   * user, read without running the CLI; undefined when it can't tell.
   */
  readInstalledPlugins?: (
    agent: PluginCliAgent,
    plugins: string[]
  ) => string[] | undefined;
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
    // A project-scope install covers one checkout only. A disabled plugin is
    // still installed; installing it again would not re-enable it.
    installedPlugins: (stdout) =>
      asArray(JSON.parse(stdout))
        .filter((p) => p?.scope === 'user')
        .map((p) => p?.id),
    marketplaces: (stdout) => asArray(JSON.parse(stdout)).map((m) => m?.name),
    addMarketplace: ['plugin', 'marketplace', 'add', CLAUDE_MARKETPLACE_URL],
    install: (plugin) => ['plugin', 'install', plugin, '--scope', 'user'],
  },
  codex: {
    installedPlugins: (stdout) =>
      asArray(JSON.parse(stdout)?.installed)
        .filter((p) => p?.installed !== false)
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
 * When the CLI is not on the PATH but the user has the agent's config dir, it
 * runs the CLI through npx instead; without the dir, it only prints the
 * commands. Does nothing in CI. In check mode it only reports what is missing,
 * and never downloads the CLI: without it, it reads the agent's own records
 * of installed plugins. The CLIs ask nothing, so it also installs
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
  const cli = agentClis[agent];
  const displayName = displayNames[agent];
  const manualCommands = [
    cli.addMarketplace,
    ...plugins.map((p) => cli.install(p)),
  ].map((args) => `  ${agent} ${args.join(' ')}`);

  let runCli = context.runCli ?? runAgentCli;
  let command: string = agent;
  let viaNpx = false;

  const step = async (args: string[]): Promise<string> => {
    let result = await runCli(agent, args);
    if (!result && !viaNpx) {
      if (context.check) {
        throw new AgentNotFound();
      }
      if (!(context.hasUserConfigDir ?? hasUserConfigDir)(agent)) {
        results.messages.push({
          title: `If you use ${displayName}, install the Nx plugins for your user`,
          bodyLines: [
            `\`${agent}\` is not on the PATH, so Nx could not install them. Run:`,
            ...manualCommands,
          ],
        });
        throw new AgentNotFound();
      }
      viaNpx = true;
      runCli = context.runNpx ?? runAgentCliWithNpx;
      command = `npx -y ${npmPackages[agent]}`;
      results.messages.push({
        title: `\`${agent}\` is not on the PATH, so Nx runs it through npx (${npmPackages[agent]})`,
      });
      result = await runCli(agent, args);
    }
    if (!result) {
      throw new CliStepError(`\`npx\` is not on the PATH`);
    }
    if (result.code !== 0) {
      // npm adds notices after the CLI's own output when it runs through npx.
      const said = (result.stderr.trim() || result.stdout.trim())
        .split('\n')
        .filter((line) => line.trim() && !/^npm (notice|warn)/i.test(line))
        .pop();
      throw new CliStepError(
        `\`${command} ${args.join(' ')}\` ${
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
        `\`${command}\` did not list its plugins as JSON; it may be too old to install plugins`
      );
    }
  };

  try {
    let installed: string[];
    try {
      installed = parsed(
        await step(['plugin', 'list', '--json']),
        cli.installedPlugins
      );
    } catch (e) {
      // Check mode never downloads the CLI, so without it the agent's own
      // records tell whether the normal run has anything to install.
      const recorded =
        e instanceof AgentNotFound &&
        context.check &&
        (context.hasUserConfigDir ?? hasUserConfigDir)(agent)
          ? (context.readInstalledPlugins ?? readInstalledPlugins)(
              agent,
              plugins
            )
          : undefined;
      if (!recorded) {
        throw e;
      }
      installed = recorded;
    }
    const missing = plugins.filter((p) => !installed.includes(p));
    if (missing.length === 0) {
      return results;
    }

    if (context.check) {
      const one = missing.length === 1;
      results.messages.push({
        title: `${missing.join(' and ')} ${
          one ? 'is' : 'are'
        } not installed for ${displayName}`,
        bodyLines: [
          `Run \`nx configure-ai-agents\` to install ${one ? 'it' : 'them'}.`,
        ],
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
        ...manualCommands,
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

function userConfigDir(agent: PluginCliAgent): string {
  return agent === 'claude'
    ? process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')
    : process.env.CODEX_HOME || join(homedir(), '.codex');
}

function hasUserConfigDir(agent: PluginCliAgent): boolean {
  return existsSync(userConfigDir(agent));
}

/**
 * Reads the plugins Claude Code (`plugins/installed_plugins.json`) or Codex
 * (`config.toml`) records as installed for the user, enabled or not. A missing
 * file means none are.
 */
function readInstalledPlugins(
  agent: PluginCliAgent,
  plugins: string[]
): string[] | undefined {
  const file = join(
    userConfigDir(agent),
    agent === 'claude'
      ? join('plugins', 'installed_plugins.json')
      : 'config.toml'
  );
  if (!existsSync(file)) {
    return [];
  }
  try {
    const contents = readFileSync(file, 'utf-8');
    if (agent === 'codex') {
      const config = TOML.parse(contents) as {
        plugins?: Record<string, unknown>;
      };
      return plugins.filter((p) => !!config.plugins?.[p]);
    }
    const records = JSON.parse(contents)?.plugins;
    if (!records || typeof records !== 'object') {
      return undefined;
    }
    return plugins.filter((p) =>
      asArray(records[p]).some((r) => r?.scope === 'user')
    );
  } catch {
    return undefined;
  }
}

// Adding the marketplace and installing a plugin each clone from GitHub.
const CLI_TIMEOUT_MS = 120_000;
// The first npx call also downloads the CLI's package.
const NPX_FIRST_TIMEOUT_MS = 300_000;
const npxPackagesFetched = new Set<PluginCliAgent>();

function runAgentCli(
  agent: PluginCliAgent,
  args: string[]
): Promise<CliResult | undefined> {
  return run(agent, args, CLI_TIMEOUT_MS);
}

async function runAgentCliWithNpx(
  agent: PluginCliAgent,
  args: string[]
): Promise<CliResult | undefined> {
  const first = !npxPackagesFetched.has(agent);
  npxPackagesFetched.add(agent);
  return run(
    'npx',
    ['-y', npmPackages[agent], ...args],
    first ? NPX_FIRST_TIMEOUT_MS : CLI_TIMEOUT_MS
  );
}

function run(
  command: string,
  args: string[],
  timeout: number
): Promise<CliResult | undefined> {
  return new Promise((resolve, reject) => {
    // Through cmd.exe, a missing CLI is an exit code, not ENOENT.
    if (process.platform === 'win32' && !isOnWindowsPath(command)) {
      return resolve(undefined);
    }
    execFile(
      command,
      args,
      {
        timeout,
        maxBuffer: 16 * 1024 * 1024,
        // Windows installs the agents' CLIs and npx as .cmd shims.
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
    .map((dir) => (/^".*"$/.test(dir) ? dir.slice(1, -1) : dir))
    .some(
      (dir) =>
        dir && extensions.some((ext) => existsSync(join(dir, command + ext)))
    );
}
