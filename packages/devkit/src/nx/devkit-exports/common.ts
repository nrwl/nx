import { requireNxSubject } from '../require-nx-subject';

export = requireNxSubject<typeof import('nx/src/devkit-exports/common')>(
  'nx/src/devkit-exports/common',
  'nx/src/devkit-exports'
);
