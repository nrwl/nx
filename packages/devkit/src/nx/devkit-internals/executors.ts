import { requireNxTopic } from '../require-nx-topic';

export = requireNxTopic<typeof import('nx/src/devkit-internals/executors')>(
  'nx/src/devkit-internals/executors',
  'nx/src/devkit-internals'
);
