import { CommandModule } from 'yargs';
import { handleImport } from '../../utils/handle-import';
import { linkToNxDevAndExamples } from '../yargs-utils/documentation';

export type ResetCommandOptions = {
  onlyCache?: boolean;
  onlyDaemon?: boolean;
  onlyWorkspaceData?: boolean;
  onlyCloud?: boolean;
};

export const yargsResetCommand: CommandModule<
  Record<string, unknown>,
  ResetCommandOptions
> = {
  command: 'reset',
  describe:
    'Clears cached Nx artifacts and metadata about the workspace and shuts down the Nx Daemon. A full reset also removes shared data in ~/.nx left by workspaces no longer checked out anywhere.',
  aliases: ['clear-cache'],
  builder: (yargs) =>
    linkToNxDevAndExamples(yargs, 'reset')
      .option('onlyCache', {
        description:
          'Clears the Nx cache directory. This will remove all local cache entries for tasks, but will not affect the remote cache.',
        type: 'boolean',
      })
      .option('onlyDaemon', {
        description:
          'Stops the Nx Daemon and clears its workspace data, it will be restarted fresh when the next Nx command is run.',
        type: 'boolean',
      })
      .option('onlyCloud', {
        description:
          'Resets the Nx Cloud client. NOTE: Does not clear the remote cache.',
        type: 'boolean',
      })
      .option('onlyWorkspaceData', {
        description:
          'Clears the workspace data directory. Used by Nx to store cached data about the current workspace (e.g. partial results, incremental data, etc).',
        type: 'boolean',
      }),
  handler: async (argv) =>
    (await handleImport('./reset.js', __dirname)).resetHandler(argv),
};
