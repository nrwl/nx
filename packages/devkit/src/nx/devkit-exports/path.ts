import { requireNxSubject } from '../require-nx-subject';

export = requireNxSubject<typeof import('nx/src/devkit-exports/path')>(
  'nx/src/devkit-exports/path',
  'nx/src/devkit-exports'
);
