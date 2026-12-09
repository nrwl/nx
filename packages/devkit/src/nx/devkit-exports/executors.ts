import { requireNxTopic } from '../require-nx-topic';

export = requireNxTopic<typeof import('nx/src/devkit-exports/executors')>(
  'nx/src/devkit-exports/executors',
  'nx/src/devkit-exports'
);
