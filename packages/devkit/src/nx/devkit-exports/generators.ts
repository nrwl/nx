import { requireNxTopic } from '../require-nx-topic';

export = requireNxTopic<typeof import('nx/src/devkit-exports/generators')>(
  'nx/src/devkit-exports/generators',
  'nx/src/devkit-exports'
);
