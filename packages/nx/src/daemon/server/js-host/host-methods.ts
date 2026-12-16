import { readNxJson } from '../../../config/nx-json';
import { executorProjects } from '../../../native/transform-objects';
import { getRootTsConfigPath } from '../../../plugins/js/utils/typescript';
import { ultracacheEligibilityOptions } from '../../../ultracache/overrides';
import { readJsonFile } from '../../../utils/fileutils';
import {
  readNativeGraphInput,
  resolveContinuousExecutors,
} from '../../../project-graph/build-project-graph-native';
import { resolvePlugins } from '../../../project-graph/native-project-graph-engine';
import {
  daemonGraphError,
  getCachedSerializedProjectGraphPromise,
} from '../project-graph-incremental-recomputation';
import { workspaceRoot } from '../../../utils/workspace-root';
import { agentStatuses } from '../handle-configure-ai-agents';

/**
 * What the Rust daemon asks the host for: the parts of a graph build that
 * need Node, such as module resolution and reading executor schemas.
 */
export const hostMethods: Record<string, (args: any) => Promise<unknown>> = {
  READ_GRAPH_INPUTS: () => readNativeGraphInput(readNxJson(workspaceRoot)),
  RESOLVE_PLUGINS: (resolution) => resolvePlugins(resolution),
  RESOLVE_EXECUTORS: (lookup) => resolveContinuousExecutors(lookup),
  // The error classes and their messages are defined in JS.
  GRAPH_ERROR: () => daemonGraphError(),
  // What `NativeTaskHasherImpl` reads before building its hasher.
  HASHER_INPUTS: async () => {
    const { projectGraph } = await getCachedSerializedProjectGraphPromise();
    let tsConfig: { compilerOptions?: { paths?: unknown } } = {};
    let paths = {};
    const rootTsConfigPath = getRootTsConfigPath();
    if (rootTsConfigPath) {
      tsConfig = readJsonFile(rootTsConfigPath);
      paths = tsConfig.compilerOptions?.paths ?? {};
      delete tsConfig.compilerOptions?.paths;
    }
    return {
      nxJson: { namedInputs: readNxJson(workspaceRoot).namedInputs },
      tsConfig: JSON.stringify(tsConfig),
      paths,
      rootTsConfigPath,
      executorProjects: projectGraph ? executorProjects(projectGraph) : {},
    };
  },
  // Dry-runs the `set-up-ai-agents` generator of the workspace's Nx.
  AI_AGENTS_STATUS: async () =>
    agentStatuses(await import('../../../ai/utils.js')),
  CUSTOM_HASHER_TASK_IDS: async (taskGraph) => {
    const { projectGraph } = await getCachedSerializedProjectGraphPromise();
    return projectGraph
      ? ultracacheEligibilityOptions(projectGraph, taskGraph)
          .customHasherTaskIds
      : [];
  },
};
