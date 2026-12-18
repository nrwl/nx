import { requireNxSubject } from '../require-nx-subject';

export = requireNxSubject<typeof import('nx/src/devkit-internals/hash')>(
  'nx/src/devkit-internals/hash',
  'nx/src/devkit-internals'
);
