import { requireNxSubject } from '../require-nx-subject';

export = requireNxSubject<typeof import('nx/src/devkit-exports/nx-json')>(
  'nx/src/devkit-exports/nx-json',
  'nx/src/devkit-exports'
);
