import { requireNxTopic } from '../require-nx-topic';

export = requireNxTopic<typeof import('nx/src/devkit-internals/graph-plugins')>(
  'nx/src/devkit-internals/graph-plugins',
  'nx/src/devkit-internals'
);
