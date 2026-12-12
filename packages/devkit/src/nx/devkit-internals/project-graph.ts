import { requireNxTopic } from '../require-nx-topic';

export = requireNxTopic<typeof import('nx/src/devkit-internals/project-graph')>(
  'nx/src/devkit-internals/project-graph',
  'nx/src/devkit-internals'
);
