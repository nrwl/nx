// nx internals for @nx/devkit. See ../devkit-internals.ts for the version rules.
export {
  mergeTargetConfigurations,
  resolveCommandSyntacticSugar,
  resolveNxTokensInOptions,
} from '../project-graph/utils/project-configuration/target-merging';

export { emitPluginWorkerLog } from '../project-graph/plugins/isolation/worker-streaming';

// Sourced from the leaf module rather than ../utils/plugins: the barrel index
// pulls output.ts and core-plugins.ts into the eager closure for a function that
// depends on neither.
export { deriveGroupNameFromTarget } from '../utils/plugins/atomizer-utils';
