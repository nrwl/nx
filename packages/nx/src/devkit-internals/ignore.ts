// nx internals for @nx/devkit. See ../devkit-internals.ts for the version rules.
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
