// nx internals for @nx/devkit. See ../devkit-internals.ts for the version rules.
export { calculateDefaultProjectName } from '../config/calculate-default-project-name';

// Only the tree-bound checkers and their type cross the boundary. The
// primitives they are built from carry preconditions a caller can violate - a
// chain must be resolved from the file's own directory, and the array it
// returns is the memo cache itself - and nothing outside this package needs
// them.
export {
  createGitIgnoreChecker,
  createOxfmtIgnoreChecker,
  createPrettierIgnoreChecker,
  type TreeIgnoreChecker,
} from '../utils/ignore';

export {
  selectPrompt,
  multiselectPrompt,
  textPrompt,
  confirmationPrompt,
  type Choice as PromptChoice,
} from '../utils/prompt-helpers';

export { sortObjectByKeys } from '../utils/object-sort';

export {
  isUsingPrettierInTree,
  prettierConfigFiles,
} from '../utils/formatters/prettier';

export { detectFormatter, detectFormatterInTree } from '../utils/formatters';

export type { FormatterType } from '../utils/formatters';

export {
  formatFilesWithOxfmt,
  oxfmtConfigFiles,
} from '../utils/formatters/oxfmt';

export { toNewFormat, toOldFormat } from '../adapter/angular-json';

export { setupAiAgentsGenerator } from '../ai/set-up-ai-agents/set-up-ai-agents';

export type { Agent } from '../ai/utils';

export type { GeneratorInformation } from '../command-line/generate/generator-utils';

export { getGeneratorInformation } from '../command-line/generate/generator-utils';

export { FsTree, flushChanges } from '../generators/tree';

export { getRelativeProjectJsonSchemaPath } from '../generators/utils/project-configuration';

export { connectToNxCloud } from '../nx-cloud/generators/connect-to-nx-cloud/connect-to-nx-cloud';
