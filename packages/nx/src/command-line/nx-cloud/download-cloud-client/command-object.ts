import { CommandModule } from 'yargs';
import { handleImport } from '../../../utils/handle-import';
import { exitWithHelpIfRequested } from '../../yargs-utils/documentation';
import { withVerbose } from '../../yargs-utils/shared-options';

export const yargsDownloadCloudClientCommand: CommandModule = {
  command: 'download-cloud-client',
  describe: 'Download the Nx Cloud client.',
  builder: (yargs) => withVerbose(yargs),
  handler: async (args: any) => {
    exitWithHelpIfRequested();
    process.exit(
      await (
        await handleImport('./download-cloud-client.js', __dirname)
      ).downloadCloudClientHandler(args)
    );
  },
};
