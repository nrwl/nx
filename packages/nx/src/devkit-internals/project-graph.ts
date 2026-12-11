// nx internals for @nx/devkit. See ../devkit-internals.ts for the version rules.
export { findMatchingProjects } from '../utils/find-matching-projects';

export {
  createProjectRootMappingsFromProjectConfigurations,
  createProjectRootMappings,
  findProjectForPath,
} from '../project-graph/utils/find-project-for-path';

export {
  checkCircularPath,
  circularPathHasPair,
  expandIgnoredCircularDependencies,
  findFilesInCircularPath,
  findFilesWithDynamicImports,
  getPath,
  pathExists,
} from '../project-graph/utils/project-graph-paths';

export type { FileDataDependency } from '../config/project-graph';

export {
  fileDataDepTarget,
  fileDataDepType,
  isProjectGraphExternalNode,
  isProjectGraphProjectNode,
} from '../config/project-graph';

export type { UnregisterCallback } from '../daemon/client/daemon-client';
export type { ChangedFile } from '../daemon/message-types/messages';

export { daemonClient } from '../daemon/client';

export { transformProjectGraphForProjectMatching } from '../native/transform-objects';

// NOTE: distinct from @nx/devkit's public FileChange (generators/tree.ts), which
// describes a pending Tree write ({ path, type: 'CREATE' | 'DELETE' | 'UPDATE',
// content }). This one describes a per-file diff ({ file, getChanges }). The two
// barrels are routinely imported side by side, so an editor auto-import can
// silently pick the wrong — but structurally plausible — FileChange.
export type { Change, FileChange } from '../project-graph/file-utils';

export {
  DeletedFileChange,
  LockFileChange,
  TEN_MEGABYTES,
  WholeFileChange,
  calculateFileChanges,
  defaultFileRead,
  isDeletedFileChange,
  isLockFileChange,
  isWholeFileChange,
  readPackageJson,
} from '../project-graph/file-utils';

export type { FileMapCache } from '../project-graph/nx-deps-cache';

export {
  readFileMapCache,
  readSourceMapsCache,
} from '../project-graph/nx-deps-cache';

export { isNpmProject } from '../project-graph/operators';

export {
  buildProjectGraphAndSourceMapsWithoutDaemon,
  createProjectGraphAndSourceMapsAsync,
  handleProjectGraphError,
  readCachedProjectConfiguration,
} from '../project-graph/project-graph';

export { preventRecursionInGraphConstruction } from '../project-graph/prevent-recursion';

export type { ProjectRootMappings } from '../project-graph/utils/find-project-for-path';

export { createFileMapUsingProjectGraph } from '../project-graph/file-map-utils';

export {
  findAllProjectNodeDependencies,
  getProjectSourceRoot,
} from '../utils/project-graph-utils';
