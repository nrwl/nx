import { requireNxSubject } from '../require-nx-subject';

export = requireNxSubject<typeof import('nx/src/devkit-internals/sync')>(
  'nx/src/devkit-internals/sync',
  'nx/src/devkit-internals'
);
