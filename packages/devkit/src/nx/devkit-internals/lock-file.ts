import { requireNxSubject } from '../require-nx-subject';

export = requireNxSubject<typeof import('nx/src/devkit-internals/lock-file')>(
  'nx/src/devkit-internals/lock-file',
  'nx/src/devkit-internals'
);
