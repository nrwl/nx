import { CommandModule } from 'yargs';
import { handleImport } from '../../utils/handle-import';
import { linkToNxDevAndExamples } from '../yargs-utils/documentation';

export const yargsListCommand: CommandModule = {
  command: 'list [plugin]',
  describe:
    'Lists installed plugins, capabilities of installed plugins and other available plugins.',
  builder: (yargs) =>
    linkToNxDevAndExamples(yargs, 'list')
      .positional('plugin', {
        type: 'string',
        description: 'The name of an installed plugin to query.',
      })
      .option('json', {
        type: 'boolean',
        description: 'Output JSON.',
      }),
  handler: async (args: any) => {
    await (await handleImport('./list.js', __dirname)).listHandler(args);
    process.exit(0);
  },
};
