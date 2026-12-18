import { requireNxSubject } from '../require-nx-subject';

export = requireNxSubject<typeof import('nx/src/devkit-exports/logger')>(
  'nx/src/devkit-exports/logger',
  'nx/src/devkit-exports'
);
