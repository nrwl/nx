import { requireNxTopic } from '../require-nx-topic';

export = requireNxTopic<typeof import('nx/src/devkit-internals/generators')>(
  'nx/src/devkit-internals/generators',
  'nx/src/devkit-internals'
);
