import { requireNxTopic } from '../require-nx-topic';

export = requireNxTopic<typeof import('nx/src/devkit-internals/workspace')>(
  'nx/src/devkit-internals/workspace',
  'nx/src/devkit-internals'
);
