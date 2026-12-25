import { requireNxSubject } from '../require-nx-subject';

export = requireNxSubject<typeof import('nx/src/devkit-internals/task-env')>(
  'nx/src/devkit-internals/task-env',
  'nx/src/devkit-internals'
);
