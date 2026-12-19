import { requireNxSubject } from '../require-nx-subject';

export = requireNxSubject<typeof import('nx/src/devkit-exports/hash')>(
  'nx/src/devkit-exports/hash',
  'nx/src/devkit-exports'
);
