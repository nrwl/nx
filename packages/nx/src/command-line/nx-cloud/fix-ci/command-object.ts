import { CommandModule } from 'yargs';
import { withVerbose } from '../../yargs-utils/shared-options';
import { handleImport } from '../../../utils/handle-import';

export const yargsFixCiCommand: CommandModule = {
  command: 'fix-ci [options]',
  describe:
    'Fixes CI failures. This command is an alias for [`nx-cloud fix-ci`](/docs/reference/nx-cloud/ci-commands#nx-cloud-fix-ci).',
  builder: (yargs) =>
    withVerbose(yargs)
      .help(false)
      .showHelpOnFail(false)
      .option('help', { describe: 'Show help.', type: 'boolean' }),
  handler: async (args: any) => {
    process.exit(
      await (await handleImport('./fix-ci.js', __dirname)).fixCiHandler(args)
    );
  },
};
