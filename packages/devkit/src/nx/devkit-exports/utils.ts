import { requireNxTopic } from '../require-nx-topic';

export = requireNxTopic<typeof import('nx/src/devkit-exports/utils')>(
  'nx/src/devkit-exports/utils',
  'nx/src/devkit-exports'
);
