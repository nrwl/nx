// nx internals for @nx/devkit. See ../devkit-internals.ts for the version rules.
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
