import { requireNxSubject } from '../require-nx-subject';

export = requireNxSubject<typeof import('nx/src/devkit-exports/tree')>(
  'nx/src/devkit-exports/tree',
  'nx/src/devkit-exports'
);
