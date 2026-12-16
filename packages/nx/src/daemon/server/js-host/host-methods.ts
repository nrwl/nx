import { readNxJson } from '../../../config/nx-json';
import {
  readNativeGraphInput,
  resolveContinuousExecutors,
} from '../../../project-graph/build-project-graph-native';
import { resolvePlugins } from '../../../project-graph/native-project-graph-engine';
import { daemonGraphError } from '../project-graph-incremental-recomputation';
import { workspaceRoot } from '../../../utils/workspace-root';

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
};
