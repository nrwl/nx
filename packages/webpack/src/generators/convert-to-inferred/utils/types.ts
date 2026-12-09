import type { ProjectGraph } from '@nx/devkit/project-graph';
import type { AggregatedLog } from '@nx/devkit/internals/generators';

export type MigrationContext = {
  logger: AggregatedLog;
  projectGraph: ProjectGraph;
  workspaceRoot: string;
};

export type TransformerContext = MigrationContext & {
  projectName: string;
  projectRoot: string;
};
