import { requireNxTopic } from '../require-nx-topic';

export = requireNxTopic<typeof import('nx/src/devkit-internals/release')>(
  'nx/src/devkit-internals/release',
  'nx/src/devkit-internals'
);
