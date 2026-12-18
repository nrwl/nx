import { requireNxSubject } from '../require-nx-subject';

export = requireNxSubject<typeof import('nx/src/devkit-internals/typescript')>(
  'nx/src/devkit-internals/typescript',
  'nx/src/devkit-internals'
);
