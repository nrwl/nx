import { requireNxTopic } from '../require-nx-topic';

export = requireNxTopic<typeof import('nx/src/devkit-exports/workspace')>(
  'nx/src/devkit-exports/workspace',
  'nx/src/devkit-exports'
);
