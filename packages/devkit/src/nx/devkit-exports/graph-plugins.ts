import { requireNxTopic } from '../require-nx-topic';

export = requireNxTopic<typeof import('nx/src/devkit-exports/graph-plugins')>(
  'nx/src/devkit-exports/graph-plugins',
  'nx/src/devkit-exports'
);
