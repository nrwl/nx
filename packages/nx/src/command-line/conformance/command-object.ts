import type { Argv, CommandModule } from 'yargs';
import { resolveInstalledPackage } from '../../utils/installation-directory';
import { output } from '../../utils/output';
import { withVerbose } from '../yargs-utils/shared-options';

export type ConformanceCommand = 'conformance' | 'conformance:check';

const descriptions: Record<ConformanceCommand, string> = {
  conformance: 'Run configured conformance rules and their fix generators.',
  'conformance:check':
    'Run configured conformance rules without running fix generators, useful for CI.',
};

export function resolveConformanceCommandObject(
  command: ConformanceCommand
): CommandModule {
  let pluginPath: string;
  try {
    pluginPath = resolveInstalledPackage('@nx/conformance', [__dirname]);
  } catch (e) {
    return isConformanceNotInstalled(e)
      ? createMissingConformanceCommand(command)
      : createUnloadableConformanceCommand(command, e);
  }

  // Every nx command registers this one, so the plugin loads only when it runs.
  let pluginCommand: CommandModule | undefined;
  const load = () =>
    (pluginCommand ??= loadPluginCommandObject(pluginPath, command));

  return {
    command,
    describe: descriptions[command],
    builder: (yargs) => {
      const { builder } = load();
      return builder
        ? (builder as (yargs: Argv) => Argv)(withVerbose(yargs))
        : yargs;
    },
    handler: (args) => load().handler(args),
  };
}

function loadPluginCommandObject(
  pluginPath: string,
  command: ConformanceCommand
): CommandModule {
  try {
    const conformance = require(pluginPath);
    return command === 'conformance'
      ? conformance.yargsConformanceCommand
      : conformance.yargsConformanceCheckCommand;
  } catch (e) {
    return createUnloadableConformanceCommand(command, e);
  }
}

// Only a missing @nx/conformance itself means the plugin is not installed.
// Any other load error is a broken install and is reported as such.
function isConformanceNotInstalled(e: unknown): boolean {
  return (
    (e as NodeJS.ErrnoException)?.code === 'MODULE_NOT_FOUND' &&
    (e as Error).message.includes(`'@nx/conformance'`)
  );
}

function createMissingConformanceCommand(
  command: ConformanceCommand
): CommandModule {
  return {
    command,
    // Hidden from --help until the plugin is installed
    describe: false,
    handler: () => {
      output.error({
        title: `nx ${command} requires the @nx/conformance plugin`,
        bodyLines: [
          'Install it by running `nx add @nx/conformance`.',
          '',
          'To learn more, visit https://nx.dev/docs/reference/conformance/overview',
        ],
      });
      process.exit(1);
    },
  };
}

function createUnloadableConformanceCommand(
  command: ConformanceCommand,
  error: unknown
): CommandModule {
  return {
    command,
    describe: false,
    handler: () => {
      output.error({
        title: `nx ${command} could not load the @nx/conformance plugin`,
        bodyLines: [
          error instanceof Error ? error.message : String(error),
          '',
          'Reinstall your dependencies, and make sure @nx/conformance matches your nx version.',
        ],
      });
      process.exit(1);
    },
  };
}
