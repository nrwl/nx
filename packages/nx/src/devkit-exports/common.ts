// Public API of @nx/devkit. See ../devkit-exports.ts before adding to it.
/**
 * @category Workspace
 */
export type {
  ProjectConfiguration,
  ProjectsConfigurations,
  ProjectType,
  TargetConfiguration,
  TargetDependencyConfig,
} from '../config/workspace-json-project-json';

/**
 * @category Workspace
 */
export type {
  ExpandedPluginConfiguration,
  ImplicitDependencyEntry,
  ImplicitJsonSubsetDependency,
  NxAffectedConfig,
  NxConformanceConfiguration,
  NxOwnersConfiguration,
  NxJsonConfiguration,
  PluginConfiguration,
  TargetDefaults,
  TargetDefaultEntry,
  TargetDefaultValue,
  TargetDefaultArrayEntry,
  TargetDefaultFilter,
} from '../config/nx-json';

/**
 * @category Project Graph
 */
export type {
  FileData,
  FileMap,
  ProjectFileMap,
  ProjectGraph,
  ProjectGraphDependency,
  ProjectGraphExternalNode,
  ProjectGraphProjectNode,
} from '../config/project-graph';

export type { GraphJson } from '../command-line/graph/graph';

export { StaleProjectGraphCacheError } from '../project-graph/error-types';

/**
 * @category Utils
 */
export { reverse } from '../project-graph/operators';

export type {
  CreateMetadataContext,
  CreateMetadata,
  ProjectsMetadata,
  PostTasksExecution,
  PostTasksExecutionContext,
  PreTasksExecution,
  PreTasksExecutionContext,
} from '../project-graph/plugins/public-api';

/**
 * @category Tasks
 */
export type { Task, TaskGraph, TaskGraphEdge } from '../config/task-graph';

/**
 * @category Tasks
 */
export type { TaskResult, TaskResults } from '../tasks-runner/life-cycle';

/**
 * @category Tree
 */
export type { FileChange, Tree } from '../generators/tree';

/**
 * @category Generators
 */
export { readJson, updateJson, writeJson } from '../generators/utils/json';

/**
 * @category Utils
 */
export { parseJson, serializeJson, stripJsonComments } from '../utils/json';

/**
 * @category Utils
 */
export type { JsonParseOptions, JsonSerializeOptions } from '../utils/json';

/**
 * @category Utils
 */
export { readJsonFile, writeJsonFile } from '../utils/fileutils';

/**
 * @category Logger
 */
export { logger } from '../utils/logger';

/**
 * @category Utils
 */
export { output } from '../utils/output';

/**
 * @category Utils
 */
export { stripIndents } from '../utils/strip-indents';

/**
 * @category Utils
 */
export { hashArray } from '../hasher/file-hasher';

/**
 * @category Utils
 */
export { joinPathFragments, normalizePath } from '../utils/path';

/**
 * @category Utils
 */
export { workspaceRoot } from '../utils/workspace-root';

/**
 * @category Utils
 */
export { cacheDir } from '../utils/cache-directory';

/**
 * @category Package Manager
 */
export type { PackageManager } from '../utils/package-manager';

/**
 * @category Package Manager
 */
export {
  detectPackageManager,
  getPackageManagerCommand,
  getPackageManagerVersion,
  isWorkspacesEnabled,
} from '../utils/package-manager';
