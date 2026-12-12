import type { ExecutorContext } from '@nx/devkit/executors';
import { joinPathFragments } from '@nx/devkit/utils';
import { parseTargetString, runExecutor } from '@nx/devkit/executors';
import {
  calculateProjectBuildableDependencies,
  createTmpTsConfig,
} from '@nx/js/internal';
import type { DelegateBuildExecutorSchema } from './schema';

export async function* delegateBuildExecutor(
  options: DelegateBuildExecutorSchema,
  context: ExecutorContext
) {
  const { projectName, targetName } = context;
  if (!projectName || !targetName) {
    throw new Error(
      'The "delegate-build" executor must be run for a project target.'
    );
  }
  const { target, dependencies } = calculateProjectBuildableDependencies(
    context.taskGraph,
    context.projectGraph,
    context.root,
    projectName,
    targetName,
    context.configurationName
  );

  options.tsConfig = createTmpTsConfig(
    joinPathFragments(context.root, options.tsConfig),
    context.root,
    target.data.root,
    dependencies
  );

  const { buildTarget, ...targetOptions } = options;
  const delegateTarget = parseTargetString(buildTarget, context);

  yield* await runExecutor(delegateTarget, targetOptions, context);
}

export default delegateBuildExecutor;
