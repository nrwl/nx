import { requireNxSubject } from '../require-nx-subject';

export = requireNxSubject<typeof import('nx/src/devkit-internals/catalog')>(
  'nx/src/devkit-internals/catalog',
  'nx/src/devkit-internals'
);
