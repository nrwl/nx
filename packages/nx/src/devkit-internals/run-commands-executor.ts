// nx internals for @nx/devkit. See ../devkit-internals.ts for the version rules.
export { default as runCommandsExecutor } from '../executors/run-commands/run-commands.impl';
export type { RunCommandsOptions } from '../executors/run-commands/run-commands.impl';
export {
  LARGE_BUFFER,
  interpolateArgsIntoCommand,
  normalizeArgs as normalizeRunCommandsArgs,
} from '../executors/run-commands/run-commands.impl';
