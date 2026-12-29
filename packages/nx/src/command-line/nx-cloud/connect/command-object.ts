import { Argv, CommandModule } from 'yargs';
import { handleImport } from '../../../utils/handle-import';
import {
  exitWithHelpIfRequested,
  linkToNxDevAndExamples,
} from '../../yargs-utils/documentation';
import { withVerbose } from '../../yargs-utils/shared-options';

export const yargsConnectCommand: CommandModule = {
  command: 'connect',
  aliases: ['connect-to-nx-cloud'],
  describe: `Connect workspace to Nx Cloud.`,
  builder: (yargs) =>
    linkToNxDevAndExamples(withConnectOptions(yargs), 'connect'),
  handler: async (args: any) => {
    exitWithHelpIfRequested();
    const checkRemote = process.env.NX_SKIP_CHECK_REMOTE !== 'true';
    const { connectToNxCloudCommand, exitOnNxCloudLoginError } =
      await handleImport('./connect-to-nx-cloud.js', __dirname);
    try {
      await connectToNxCloudCommand({ ...args, checkRemote });
    } catch (e) {
      exitOnNxCloudLoginError(e);
      throw e;
    }
    process.exit(0);
  },
};

function withConnectOptions(yargs: Argv) {
  return withVerbose(yargs).option('generateToken', {
    type: 'boolean',
    description:
      'Explicitly asks for a token to be created, do not override existing tokens from Nx Cloud.',
  });
}

export const yargsViewLogsCommand: CommandModule = {
  command: 'view-logs',
  describe:
    'Enables you to view and interact with the logs via the advanced analytic UI from Nx Cloud to help you debug your issue. To do this, Nx needs to connect your workspace to Nx Cloud and upload the most recent run details. Only the metrics are uploaded, not the artefacts.',
  handler: async () => {
    exitWithHelpIfRequested();
    process.exit(
      await (await handleImport('./view-logs.js', __dirname)).viewLogs()
    );
  },
};
