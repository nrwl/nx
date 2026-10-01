import type { Argv, CommandModule } from 'yargs';
import { handleErrors } from '../../utils/handle-errors';
import { handleImport } from '../../utils/handle-import';
import { linkToNxDevAndExamples } from '../yargs-utils/documentation';
import {
  withBatch,
  withOverrides,
  withRunOneOptions,
  withTuiOptions,
} from '../yargs-utils/shared-options';

let runArgv: Argv;

function withRunOneCommandOptions(yargs: Argv) {
  runArgv = yargs;
  return withTuiOptions(withRunOneOptions(withBatch(yargs)));
}

export const yargsRunCommand: CommandModule = {
  command: 'run [project][:target][:configuration] [_..]',
  describe: `Run a target for a project
    (e.g., nx run myapp:serve:production).

    You can also use the infix notation to run a target:
    (e.g., nx serve myapp --configuration=production)

    You can skip the use of Nx cache by using the --skip-nx-cache option.`,
  builder: (yargs) =>
    linkToNxDevAndExamples(withRunOneCommandOptions(yargs), 'run'),
  handler: async (args) => {
    // `run` forwards --help to the executor, and without a target there is none.
    if (args.help && !args['project:target:configuration'] && !args.target) {
      runArgv.showHelp();
      process.exit(0);
    }
    const exitCode = await handleErrors(
      (args.verbose as boolean) ?? process.env.NX_VERBOSE_LOGGING === 'true',
      async () => {
        await handleImport('./run-one.js', __dirname).then((m) =>
          m.runOne(process.cwd(), withOverrides(args))
        );
      }
    );
    process.exit(exitCode);
  },
};

/**
 * Handles the infix notation for running a target.
 */
export const yargsNxInfixCommand: CommandModule = {
  ...yargsRunCommand,
  command: '$0 <target> [project] [_..]',
  describe: 'Run a target for a project.',
  builder: withRunOneCommandOptions,
  handler: async (args) => {
    const exitCode = await handleErrors(
      (args.verbose as boolean) ?? process.env.NX_VERBOSE_LOGGING === 'true',
      async () => {
        // Yargs parses <target> as 'undefined' if running just 'nx'
        if (!args.target || args.target === 'undefined') {
          runArgv.showHelp();
          process.exit(1);
        }
        return (await handleImport('./run-one.js', __dirname)).runOne(
          process.cwd(),
          withOverrides(args, 0)
        );
      }
    );
    process.exit(exitCode);
  },
};
