import { getCallSites } from '../utils/call-sites';

/**
 * The name of the function in project-graph.ts that builds the graph in this
 * process. Kept as a string so the daemon client can run the check below
 * without loading the graph builder.
 */
export const GRAPH_BUILDER_NAME = 'buildProjectGraphAndSourceMapsWithoutDaemon';

export function preventRecursionInGraphConstruction() {
  const allFrames = getCallSites();

  // Find the first occurrence of buildProjectGraphAndSourceMapsWithoutDaemon in the call stack.
  // This represents the current invocation and should be skipped for the recursion check.
  const firstOccurrenceIndex = allFrames.findIndex(
    (f) => f.getFunctionName() === GRAPH_BUILDER_NAME
  );

  let stackframes: NodeJS.CallSite[];

  if (firstOccurrenceIndex !== -1) {
    // Skip the current invocation frame and any consecutive frames with the same function name.
    // Some runtimes (e.g. Bun) include extra async frames for the same call, which would
    // otherwise cause a false positive loop detection.
    let startIndex = firstOccurrenceIndex + 1;
    while (
      startIndex < allFrames.length &&
      allFrames[startIndex].getFunctionName() === GRAPH_BUILDER_NAME
    ) {
      startIndex++;
    }
    stackframes = allFrames.slice(startIndex);
  } else {
    // If buildProjectGraphAndSourceMapsWithoutDaemon is not in the stack (e.g., when called
    // from daemon client), fall back to the original slice(2) behavior.
    // preventRecursionInGraphConstruction -> callee -> ...
    stackframes = allFrames.slice(2);
  }

  if (
    stackframes.some((f) => {
      const functionName = f.getFunctionName();
      const fileName = f.getFileName() || '';
      return (
        functionName === GRAPH_BUILDER_NAME ||
        (['createNodes', 'createDependencies', 'createMetadata'].includes(
          functionName || ''
        ) &&
          fileName.endsWith('plugin-worker.js'))
      );
    })
  ) {
    throw new Error(
      `Project graph construction cannot be performed due to a loop detected in the call stack. This can happen if 'createProjectGraphAsync' is called directly or indirectly during project graph construction.\n` +
        'To avoid this, you can add a check against "global.NX_GRAPH_CREATION" before calling "createProjectGraphAsync".\n' +
        'Call stack:\n' +
        stackframes.join('\n')
    );
  }
}
