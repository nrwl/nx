export {
  createProjectGraphAsync,
  readCachedProjectGraph,
  readProjectsConfigurationFromProjectGraph,
} from '@nx/devkit/project-graph';
export {
  buildProjectGraphAndSourceMapsWithoutDaemon,
  createProjectGraphAndSourceMapsAsync,
  handleProjectGraphError,
  preventRecursionInGraphConstruction,
  readCachedProjectConfiguration,
} from '@nx/devkit/internals/project-graph';
