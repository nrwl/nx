import { CommandModule } from 'yargs';
import { handleImport } from '../../../utils/handle-import';
import { withVerbose } from '../../yargs-utils/shared-options';

export const yargsStopAllAgentsCommand: CommandModule = {
  command: 'stop-all-agents [options]',
  aliases: ['complete-ci-run'],
  describe:
    'Terminates all dedicated agents associated with this CI pipeline execution. This command is an alias for [`nx-cloud stop-all-agents`](/docs/reference/nx-cloud/ci-commands#nx-cloud-stop-all-workers).',
  builder: (yargs) =>
    withVerbose(yargs)
      .help(false)
      .showHelpOnFail(false)
      .option('help', { describe: 'Show help.', type: 'boolean' }),
  handler: async (args: any) => {
    process.exit(
      await (
        await handleImport('./stop-all-agents.js', __dirname)
      ).stopAllAgentsHandler(args)
    );
  },
};
