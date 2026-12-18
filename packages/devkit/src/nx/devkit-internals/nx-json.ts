import { requireNxSubject } from '../require-nx-subject';

export = requireNxSubject<typeof import('nx/src/devkit-internals/nx-json')>(
  'nx/src/devkit-internals/nx-json',
  'nx/src/devkit-internals'
);
