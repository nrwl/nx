import { requireNxTopic } from '../require-nx-topic';

export = requireNxTopic<typeof import('nx/src/devkit-internals/utils')>(
  'nx/src/devkit-internals/utils',
  'nx/src/devkit-internals'
);
