import type { ProjectConfiguration } from '@nx/devkit/workspace';
import type { Tree } from '@nx/devkit/generators';
import type { Logger, ProjectMigrationInfo } from '../../utilities';
import type { BuilderMigrator } from './builder.migrator';

export type BuilderMigratorClassType = {
  new (
    tree: Tree,
    project: ProjectMigrationInfo,
    projectConfig: ProjectConfiguration,
    logger: Logger
  ): BuilderMigrator;
};
