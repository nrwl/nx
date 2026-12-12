// nx internals for @nx/devkit. See ../devkit-internals.ts for the version rules.
export {
  registerTsProject,
  loadTsFile,
  forceRegisterEsmLoader,
  isRequireInEsmScopeError,
  isTsEsmNamedExportLinkageError,
  requireWithTsconfigFallback,
} from '../plugins/js/utils/register';

export {
  getTypescriptBackend,
  requireClassicTypescript,
  unhandledTypescriptBackend,
  useTemporaryTypescript,
  withTypescriptApi,
} from '../plugins/js/utils/typescript-backend';

export type { ApiTypescriptBackend } from '../plugins/js/utils/typescript-backend';

export {
  addSyntheticLeadingComment,
  getSyntaxErrors,
  getTypescriptAst,
  hasParseErrors,
  printList,
  printNode,
  printNodeUpdate,
  withSourceFileChecker,
} from '../plugins/js/utils/typescript-ast';

export type {
  SourceFileChecker,
  SourceFileSymbol,
  TypescriptAst,
} from '../plugins/js/utils/typescript-ast';

export {
  createTsModuleResolver,
  parseTsConfigContent,
  readTsConfig,
  readTsConfigWithoutFiles,
  transpileTypescript,
} from '../plugins/js/utils/typescript';

export * as tsEnums from '../plugins/js/utils/typescript-enums';

export type { TsConfigHost } from '../plugins/js/utils/typescript';

export {
  createLockFile,
  generatePrunedDeployOutput,
  hasTextBunLockfile,
} from '../plugins/js/lock-file/lock-file';

export { getLockFileName } from '../plugins/js/lock-file/lock-file-paths';

export { readLockFileSnapshot } from '../plugins/js/lock-file/lock-file-snapshot';

export {
  createPackageJson,
  findProjectsNpmDependencies,
} from '../plugins/js/package-json/create-package-json';

export {
  TargetProjectLocator,
  isBuiltinModuleImport,
} from '../plugins/js/project-graph/build-dependencies/target-project-locator';

export { getWorkspacePackagesFromGraph } from '../plugins/js/utils/get-workspace-packages-from-graph';

export { registerTsConfigPaths } from '../plugins/js/utils/register';

export {
  dropEmptyPeerDependencySections,
  movePeerDependencyToDependencies,
  relocatePrunedLocalPathSpec,
  resolveWorkspaceModuleDependency,
  warnUnshippableLocalPathSpec,
} from '../plugins/js/lock-file/pruned-output';
