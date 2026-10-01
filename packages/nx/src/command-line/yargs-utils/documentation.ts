import * as pc from 'picocolors';
import type { Argv } from 'yargs';
import { examples } from '../examples';

export function linkToNxDevAndExamples<T>(yargs: Argv<T>, command: string) {
  (examples[command] || []).forEach((t) => {
    yargs = yargs.example(`$0 ${t.command}`, t.description);
  });
  // The docs heading for `nx format:check` gets the anchor `#nx-formatcheck`.
  return yargs.epilog(
    pc.bold(
      `Find more information and examples at https://nx.dev/docs/reference/nx-commands#nx-${command.replace(
        /:/g,
        ''
      )}`
    )
  );
}

export function isHelpRequested(args: string[]) {
  const help = args.indexOf('--help');
  const split = args.indexOf('--');
  return help > -1 && (split === -1 || split > help);
}

/**
 * Yargs' built-in help is disabled, and bin/nx.ts parses Nx Cloud commands
 * directly, skipping initLocal's --help handling.
 */
export function exitWithHelpIfRequested(yargs: Argv) {
  if (isHelpRequested(process.argv)) {
    yargs.showHelp();
    process.exit(0);
  }
}
