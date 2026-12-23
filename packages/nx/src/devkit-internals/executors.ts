// nx internals for @nx/devkit. See ../devkit-internals.ts for the version rules.
export {
  getExecutorInformation,
  parseExecutor,
} from '../command-line/run/executor-utils';
export { calculateDefaultProjectName } from '../config/calculate-default-project-name';
export {
  combineOptionsForExecutor,
  validateOptsAgainstSchema,
} from '../utils/params';
