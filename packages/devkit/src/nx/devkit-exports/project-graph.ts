import { requireNxTopic } from '../require-nx-topic';

export = requireNxTopic<typeof import('nx/src/devkit-exports/project-graph')>(
  'nx/src/devkit-exports/project-graph',
  'nx/src/devkit-exports'
);
