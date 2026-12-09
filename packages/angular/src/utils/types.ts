import type { ProjectConfiguration } from '@nx/devkit/workspace';

export type AngularProjectConfiguration = ProjectConfiguration & {
  prefix?: string;
};
