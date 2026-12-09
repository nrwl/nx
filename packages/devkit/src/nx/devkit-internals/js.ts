import { requireNxTopic } from '../require-nx-topic';

export = requireNxTopic<typeof import('nx/src/devkit-internals/js')>(
  'nx/src/devkit-internals/js',
  'nx/src/devkit-internals'
);
