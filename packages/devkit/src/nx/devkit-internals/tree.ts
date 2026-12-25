import { requireNxSubject } from '../require-nx-subject';

export = requireNxSubject<typeof import('nx/src/devkit-internals/tree')>(
  'nx/src/devkit-internals/tree',
  'nx/src/devkit-internals'
);
