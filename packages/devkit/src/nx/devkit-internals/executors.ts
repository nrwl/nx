import { requireNxSubject } from '../require-nx-subject';

export = requireNxSubject<typeof import('nx/src/devkit-internals/executors')>(
  'nx/src/devkit-internals/executors',
  'nx/src/devkit-internals'
);
